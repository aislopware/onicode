import { assert, it } from "@effect/vitest";
import { ProjectId, type ProviderApprovalDecision, RunId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { type HubConfirmation, HubApprovalRegistry } from "../codeMode/HubApprovalRegistry.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InstructionsProposals from "./InstructionsProposals.ts";
import * as InstructionsService from "./InstructionsService.ts";

const threadId = ThreadId.make("thread:proposals");
const runId = RunId.make("run:proposals");
const environment = { type: "environment" } as const;

/** Answers each card with `decide`, after `meanwhile` runs as if the user edited in Settings. */
const withAnswers = <A, E, R>(
  decide: ProviderApprovalDecision,
  body: (cards: Ref.Ref<ReadonlyArray<HubConfirmation>>) => Effect.Effect<A, E, R>,
  meanwhile: Effect.Effect<void, never, InstructionsService.InstructionsService> = Effect.void,
) =>
  Effect.gen(function* () {
    const cards = yield* Ref.make<ReadonlyArray<HubConfirmation>>([]);
    const services = InstructionsService.layer.pipe(
      Layer.provideMerge(Layer.merge(AgentInstructions.layer, ProjectStore.layer)),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    const registry = Layer.effect(
      HubApprovalRegistry,
      Effect.map(InstructionsService.InstructionsService, (instructions) =>
        HubApprovalRegistry.of({
          ask: () => Effect.die("unused"),
          askScript: () => Effect.die("unused"),
          respond: () => Effect.succeed(false),
          cancelExec: () => Effect.void,
          confirm: (input) =>
            Ref.update(cards, (shown) => [...shown, input]).pipe(
              Effect.andThen(
                meanwhile.pipe(
                  Effect.provideService(InstructionsService.InstructionsService, instructions),
                ),
              ),
              Effect.as(decide),
            ),
        }),
      ),
    );
    return yield* body(cards).pipe(
      Effect.provide(
        InstructionsProposals.layer.pipe(
          Layer.provideMerge(registry),
          Layer.provideMerge(services),
        ),
      ),
    );
  });

const propose = (text: string, reason?: string) =>
  InstructionsProposals.InstructionsProposals.use((proposals) =>
    proposals.propose({ threadId, runId, scope: environment, text, reason }),
  );

/** The `instructions.proposal` outcomes `effect` counted, and its exit. */
const proposalOutcomes = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const outcomes: Array<unknown> = [];
    const exit = yield* effect.pipe(
      Effect.exit,
      Effect.provideService(FeatureMetrics.FeatureMetricSink, {
        count: (name, _value, { attributes }) => {
          if (name === "instructions.proposal") outcomes.push(attributes.outcome);
        },
        distribution: () => {},
      }),
    );
    return { outcomes, exit };
  });

const savedText = InstructionsService.InstructionsService.use((service) =>
  service.read({}).pipe(Effect.map((read) => read.environment.text)),
);

it.effect("an approved proposal saves the text and shows the diff", () =>
  withAnswers("accept", (cards) =>
    Effect.gen(function* () {
      yield* InstructionsService.InstructionsService.use((service) =>
        service.write({ scope: environment, text: "Use npm.\nBe brief." }),
      );
      const result = yield* propose("Use pnpm.\nBe brief.\n", "You said so.");
      assert.strictEqual(result.status, "approved");
      assert.strictEqual(yield* savedText, "Use pnpm.\nBe brief.");
      const [card] = yield* Ref.get(cards);
      assert.deepEqual(card?.instructionsProposal, {
        scope: "environment",
        patch: "@@ -1,2 +1,2 @@\n-Use npm.\n+Use pnpm.\n Be brief.",
        addedLines: 1,
        removedLines: 1,
        reason: "You said so.",
      });
      // Old clients show only the prompt, so it carries the diff too.
      assert.include(card?.prompt, "-Use npm.\n+Use pnpm.");
    }),
  ),
);

it.effect.each([
  { case: "a decline", decide: "decline", status: "declined" },
  { case: "no answer", decide: "cancel", status: "expired" },
] as const)("$case leaves the text alone", ({ decide, status }) =>
  withAnswers(decide, () =>
    Effect.gen(function* () {
      const { outcomes, exit } = yield* proposalOutcomes(propose("Use pnpm."));
      assert.strictEqual(exit._tag === "Success" ? exit.value.status : undefined, status);
      assert.deepEqual(outcomes, ["asked", status]);
      assert.strictEqual(yield* savedText, "");
    }),
  ),
);

it.effect("an edit while the card is open wins over the approval", () =>
  withAnswers(
    "accept",
    () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* propose("Use pnpm.")).status, "conflict");
        assert.strictEqual(yield* savedText, "Use bun.");
      }),
    InstructionsService.InstructionsService.use((service) =>
      service.write({ scope: environment, text: "Use bun." }),
    ).pipe(Effect.orDie, Effect.asVoid),
  ),
);

it.effect("the same text asks nothing; a missing project counts as failed", () =>
  withAnswers("accept", (cards) =>
    Effect.gen(function* () {
      assert.strictEqual((yield* propose("")).status, "unchanged");
      assert.deepEqual(yield* Ref.get(cards), []);
      const missing = yield* proposalOutcomes(
        InstructionsProposals.InstructionsProposals.use((proposals) =>
          proposals.propose({
            threadId,
            runId,
            scope: { type: "project", projectId: ProjectId.make("project:gone") },
            text: "Use pnpm.",
          }),
        ),
      );
      assert.strictEqual(missing.exit._tag, "Failure");
      assert.deepEqual(missing.outcomes, ["failed"]);
    }),
  ),
);
