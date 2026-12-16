import { assert, it } from "@effect/vitest";
import { ProjectId, type ProviderApprovalDecision, RunId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import { type HubConfirmation, HubApprovalRegistry } from "../codeMode/HubApprovalRegistry.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
import * as InstructionsProposals from "./InstructionsProposals.ts";
import * as InstructionsService from "./InstructionsService.ts";

const threadId = ThreadId.make("thread:proposals");
const runId = RunId.make("run:proposals");
const environment = { type: "environment" } as const;

/**
 * Answers each card with `decide`, after `meanwhile` runs as if the user edited in Settings.
 * `withdrawn` holds the keys of approved cards closed as expired.
 */
const withAnswers = <A, E, R>(
  decide: ProviderApprovalDecision,
  body: (
    cards: Ref.Ref<ReadonlyArray<HubConfirmation>>,
    withdrawn: Ref.Ref<ReadonlyArray<string>>,
  ) => Effect.Effect<A, E, R>,
  meanwhile: Effect.Effect<void, never, InstructionsService.InstructionsService> = Effect.void,
  extraLayer: Layer.Layer<never> = Layer.empty,
) =>
  Effect.gen(function* () {
    const cards = yield* Ref.make<ReadonlyArray<HubConfirmation>>([]);
    const withdrawn = yield* Ref.make<ReadonlyArray<string>>([]);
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
          withdrawApproval: (input) => Ref.update(withdrawn, (keys) => [...keys, input.key]),
        }),
      ),
    );
    return yield* body(cards, withdrawn).pipe(
      Effect.provide(
        InstructionsProposals.layer.pipe(
          Layer.provideMerge(registry),
          Layer.provideMerge(services),
          Layer.provideMerge(extraLayer),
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

it.effect.each([
  {
    case: "a paragraph saved elsewhere keeps the approved one too",
    proposed: "Use npm.\nBe brief.\n\nNo emoji.",
    meanwhile: "Use npm.\nBe brief.\n\nRun tests.",
    status: "approved",
    saved: "Use npm.\nBe brief.\n\nNo emoji.\n\nRun tests.",
  },
  {
    case: "an edit to the approved lines wins and the card closes as expired",
    proposed: "Use pnpm.\nBe brief.",
    meanwhile: "Use bun.\nBe brief.",
    status: "conflict",
    saved: "Use bun.\nBe brief.",
  },
] as const)(
  "an approval after a save made while its card was open: $case",
  ({ proposed, meanwhile, status, saved }) =>
    withAnswers(
      "accept",
      (cards, withdrawn) =>
        Effect.gen(function* () {
          yield* InstructionsService.InstructionsService.use((service) =>
            service.write({ scope: environment, text: "Use npm.\nBe brief." }),
          );
          const { outcomes, exit } = yield* proposalOutcomes(propose(proposed));
          assert.strictEqual(exit._tag === "Success" ? exit.value.status : undefined, status);
          assert.deepEqual(outcomes, ["asked", status]);
          assert.strictEqual(yield* savedText, saved);
          const [card] = yield* Ref.get(cards);
          assert.deepEqual(
            yield* Ref.get(withdrawn),
            status === "conflict" ? [card?.key ?? ""] : [],
          );
        }),
      // A later save carries a later `updatedAt`, which is what the approval's write checks.
      TestClock.adjust("1 second").pipe(
        Effect.andThen(
          InstructionsService.InstructionsService.use((service) =>
            service.write({ scope: environment, text: meanwhile }),
          ),
        ),
        Effect.orDie,
        Effect.asVoid,
      ),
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

it.effect(
  "proposeWith names a linked environment, rebases conflicts, and honors shouldWithdraw",
  () =>
    Effect.gen(function* () {
      const cards = yield* Ref.make<ReadonlyArray<HubConfirmation>>([]);
      const withdrawn = yield* Ref.make<ReadonlyArray<string>>([]);
      const remoteState = yield* Ref.make({
        text: "Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5.",
        updatedAt: "t1" as string | null,
      });
      const onConfirm = yield* Ref.make<() => Effect.Effect<void>>(() => Effect.void);
      const writeMode = yield* Ref.make<"normal" | "denied" | "reply_lost">("normal");
      let version = 1;
      const services = InstructionsService.layer.pipe(
        Layer.provideMerge(Layer.merge(AgentInstructions.layer, ProjectStore.layer)),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      );
      const registry = Layer.succeed(
        HubApprovalRegistry,
        HubApprovalRegistry.of({
          ask: () => Effect.die("unused"),
          askScript: () => Effect.die("unused"),
          respond: () => Effect.succeed(false),
          cancelExec: () => Effect.void,
          confirm: (input) =>
            Ref.update(cards, (shown) => [...shown, input]).pipe(
              Effect.andThen(Ref.get(onConfirm)),
              Effect.flatMap((hook) => hook()),
              Effect.as("accept" as const),
            ),
          withdrawApproval: (input) => Ref.update(withdrawn, (keys) => [...keys, input.key]),
        }),
      );
      const layer = InstructionsProposals.layer.pipe(
        Layer.provideMerge(registry),
        Layer.provideMerge(services),
      );
      const remoteTarget = (
        environmentLabel: string,
      ): InstructionsProposals.InstructionsProposalTarget<{
        readonly _tag: "RemoteDenied" | "ReplyLost";
      }> => ({
        read: Ref.get(remoteState).pipe(
          Effect.map((state) => ({
            text: state.text,
            updatedAt: state.updatedAt,
            bytes: Buffer.byteLength(state.text, "utf8"),
            environmentLabel,
          })),
        ),
        write: ({ text, expectedUpdatedAt }) =>
          Ref.get(writeMode).pipe(
            Effect.flatMap((mode) =>
              mode === "reply_lost"
                ? Effect.fail({ _tag: "ReplyLost" as const })
                : Ref.modify<
                    { readonly text: string; readonly updatedAt: string | null },
                    InstructionsProposals.InstructionsProposalWriteOutcome
                  >(remoteState, (state) =>
                    state.updatedAt !== expectedUpdatedAt
                      ? [{ status: "conflict" }, state]
                      : [
                          {
                            status: "written",
                            bytes: Buffer.byteLength(text, "utf8"),
                            oversized: false,
                          },
                          { text, updatedAt: `t${++version}` },
                        ],
                  ),
            ),
          ),
        beforeWrite: Ref.get(writeMode).pipe(
          Effect.flatMap((mode) =>
            mode === "denied" ? Effect.fail({ _tag: "RemoteDenied" as const }) : Effect.void,
          ),
        ),
        isExpectedError: () => true,
        shouldWithdraw: (error) =>
          !(
            typeof error === "object" &&
            error !== null &&
            "_tag" in error &&
            error._tag === "ReplyLost"
          ),
      });

      yield* Effect.gen(function* () {
        const proposals = yield* InstructionsProposals.InstructionsProposals;
        // 1. Concurrent non-overlapping edit while card is open rebases cleanly without withdrawing.
        yield* Ref.set(onConfirm, () =>
          Ref.set(remoteState, {
            text: "Line 1.\nLine 2.\nLine 3.\nLine 4.\nLine 5 edited elsewhere.",
            updatedAt: "t-concurrent-1",
          }),
        );
        const rebased = yield* proposals.proposeWith({
          threadId,
          runId,
          scope: environment,
          text: "Line 1 updated.\nLine 2.\nLine 3.\nLine 4.\nLine 5.",
          reason: "Match MacBook Pro.",
          target: remoteTarget("MacBook Pro"),
        });
        assert.strictEqual(rebased.status, "approved");
        assert.strictEqual(
          (yield* Ref.get(remoteState)).text,
          "Line 1 updated.\nLine 2.\nLine 3.\nLine 4.\nLine 5 edited elsewhere.",
        );
        const [firstCard] = yield* Ref.get(cards);
        assert.strictEqual(firstCard?.instructionsProposal?.environmentLabel, "MacBook Pro");
        assert.include(firstCard?.prompt, "on MacBook Pro");
        assert.deepEqual(yield* Ref.get(withdrawn), []);

        // 2. Overlapping concurrent edit cannot rebase -> conflict and withdraws approval card.
        yield* Ref.set(onConfirm, () =>
          Ref.set(remoteState, {
            text: "Completely rewritten while waiting.",
            updatedAt: "t-concurrent-2",
          }),
        );
        const conflicted = yield* proposals.proposeWith({
          threadId,
          runId,
          scope: environment,
          text: "Line 1 replaced again.\nLine 2.\nLine 3.\nLine 4.\nLine 5 edited elsewhere.",
          target: remoteTarget("MacBook Pro"),
        });
        assert.strictEqual(conflicted.status, "conflict");
        yield* Ref.set(onConfirm, () => Effect.void);

        // 3. Definite post-approval beforeWrite failure withdraws the approval card.
        yield* Ref.set(writeMode, "denied");
        const denied = yield* proposals
          .proposeWith({
            threadId,
            runId,
            scope: environment,
            text: "Use bun.",
            target: remoteTarget("MacBook Pro"),
          })
          .pipe(Effect.flip);
        assert.deepEqual(denied, { _tag: "RemoteDenied" });

        // 4. Unknown-outcome transport failure (shouldWithdraw: false) leaves the card intact.
        yield* Ref.set(writeMode, "reply_lost");
        const lost = yield* proposals
          .proposeWith({
            threadId,
            runId,
            scope: environment,
            text: "Use bun.",
            target: remoteTarget("MacBook Pro"),
          })
          .pipe(Effect.flip);
        assert.deepEqual(lost, { _tag: "ReplyLost" });

        const shown = yield* Ref.get(cards);
        assert.deepEqual(yield* Ref.get(withdrawn), [shown[1]?.key ?? "", shown[2]?.key ?? ""]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "proposes synced shared instructions with legacy card.scope and optional syncedScope when ProfileSync is active",
  () => {
    const activeProfileSyncLayer = Layer.succeed(ProfileSyncService.ProfileSyncService, {
      isActive: Effect.succeed(true),
      publishLocalSharedInstruction: () => Effect.succeed({ published: true }),
    } as unknown as ProfileSyncService.ProfileSyncService["Service"]);
    return withAnswers(
      "accept",
      (cards) =>
        Effect.gen(function* () {
          const proposals = yield* InstructionsProposals.InstructionsProposals;
          const instructions = yield* InstructionsService.InstructionsService;
          const result = yield* proposals.propose({
            threadId,
            runId,
            scope: environment,
            syncedScope: "shared",
            text: "Always prefer Effect services.",
            reason: "Applies across all synced machines.",
          });
          assert.strictEqual(result.status, "approved");

          const shown = yield* Ref.get(cards);
          assert.strictEqual(shown.length, 1);
          assert.strictEqual(shown[0]?.instructionsProposal?.scope, "environment");
          assert.strictEqual(shown[0]?.instructionsProposal?.syncedScope, "shared");
          assert.include(shown[0]?.prompt ?? "", "all your synced machines");

          const read = yield* instructions.read({});
          assert.strictEqual(read.shared?.text, "Always prefer Effect services.");
          assert.strictEqual(read.environment.text, "");
        }),
      Effect.void,
      activeProfileSyncLayer as unknown as Layer.Layer<never>,
    );
  },
);

it.effect("rejects synced shared instruction proposals when ProfileSync is inactive", () =>
  withAnswers("accept", () =>
    Effect.gen(function* () {
      const proposals = yield* InstructionsProposals.InstructionsProposals;
      const error = yield* proposals
        .propose({
          threadId,
          runId,
          scope: environment,
          syncedScope: "shared",
          text: "Should not write without active sync.",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not_bound");
    }),
  ),
);

it.effect(
  "defaults environment instruction proposals to synced shared scope when ProfileSync has >= 2 active members",
  () => {
    const publishedShared: Array<string> = [];
    const fleetProfileSyncLayer = Layer.succeed(ProfileSyncService.ProfileSyncService, {
      isActive: Effect.succeed(true),
      status: () =>
        Effect.succeed({
          enabled: true,
          profileId: "prof-fleet",
          profileName: "My Fleet",
          memberId: "mem-a",
          replicaId: "rep-a",
          clockState: "ok",
          memberCount: 2,
          connectedPeerCount: 1,
          pendingApprovalCount: 0,
          attentionCount: 0,
          tombstoneCount: 0,
          blobBytes: 0,
          relay: null,
          lastReconciledAt: null,
        }),
      publishLocalSharedInstruction: (input: { readonly text: string }) => {
        publishedShared.push(input.text);
        return Effect.succeed({ published: true });
      },
      publishLocalMachineInstruction: () => Effect.succeed({ published: true }),
    } as unknown as ProfileSyncService.ProfileSyncService["Service"]);
    return withAnswers(
      "accept",
      (cards) =>
        Effect.gen(function* () {
          const proposals = yield* InstructionsProposals.InstructionsProposals;
          const instructions = yield* InstructionsService.InstructionsService;
          const result = yield* proposals.propose({
            threadId,
            runId,
            scope: environment,
            text: "Use bun across all machines.",
          });
          assert.strictEqual(result.status, "approved");

          const shown = yield* Ref.get(cards);
          assert.strictEqual(shown[0]?.instructionsProposal?.syncedScope, "shared");
          assert.deepEqual(publishedShared, ["Use bun across all machines."]);

          const read = yield* instructions.read({});
          assert.strictEqual(read.shared?.text, "Use bun across all machines.");
        }),
      Effect.void,
      fleetProfileSyncLayer as unknown as Layer.Layer<never>,
    );
  },
);
