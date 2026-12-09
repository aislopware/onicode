import { assert, it } from "@effect/vitest";
import {
  INSTRUCTIONS_MAX_BYTES,
  INSTRUCTIONS_WARN_BYTES,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as AgentInstructions from "../persistence/AgentInstructions.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as InstructionsService from "./InstructionsService.ts";

const layer = it.layer(
  InstructionsService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(AgentInstructions.layer, ProjectStore.layer, RepoBindings.layer),
    ),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
);

const threadId = ThreadId.make("thread:instructions");

const seedProject = (projectId: ProjectId, title: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
      ) VALUES (${projectId}, ${title}, ${`/work/${projectId}`}, '[]', '2026-12-01', '2026-12-01', NULL)
    `,
  );

const seedRun = (input: {
  readonly runId: string;
  readonly ordinal: number;
  readonly status?: string;
  readonly freshContext?: boolean;
  readonly started?: boolean;
}) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status, requested_at, payload_json
      ) VALUES (
        ${input.runId}, ${threadId}, ${input.ordinal}, 'claude', 'provider-thread:main',
        ${input.status ?? "completed"}, '2026-12-01',
        ${JSON.stringify({
          ...(input.started === false ? {} : { startedAt: "2026-12-01T00:00:00.000Z" }),
          ...(input.freshContext ? { freshContext: true } : {}),
        })}
      )
    `,
  );

const providerThread = {
  id: ProviderThreadId.make("provider-thread:main"),
  driver: "claudeAgent",
  nativeThreadRef: { nativeId: "native-1" },
} as OrchestrationV2ProviderThread;

const recordingSink = () => {
  const sent: Array<{ readonly name: string; readonly attributes: object }> = [];
  const api: FeatureMetrics.SentryMetricsApi = {
    count: (name, _value, { attributes }) => sent.push({ name, attributes }),
    distribution: (name, _value, { attributes }) => sent.push({ name, attributes }),
  };
  return { api, sent };
};

layer("InstructionsService", (it) => {
  it.effect("saves, reads, trims and removes each scope; a stale save conflicts", () =>
    Effect.gen(function* () {
      const service = yield* InstructionsService.InstructionsService;
      const projectId = ProjectId.make("project:saves");
      yield* seedProject(projectId, "Saves");
      const changes = yield* service.subscribeChanges;

      const missing = yield* service
        .read({ projectId: ProjectId.make("project:missing") })
        .pipe(Effect.flip);
      assert.strictEqual(missing.reason, "project_not_found");

      const first = yield* service.write({
        scope: { type: "environment" },
        text: "Use pnpm.\n\n  ",
        expectedUpdatedAt: null,
      });
      assert.strictEqual(first.entry.text, "Use pnpm.");
      yield* service.write({ scope: { type: "project", projectId }, text: "Ship small PRs." });
      const read = yield* service.read({ projectId });
      assert.deepEqual(
        [read.environment.text, read.project?.text, read.warnBytes],
        ["Use pnpm.", "Ship small PRs.", INSTRUCTIONS_WARN_BYTES],
      );

      // A second tab still holding the first save's time loses to the newer one.
      yield* TestClock.adjust("1 second");
      yield* service.write({ scope: { type: "environment" }, text: "Use bun." });
      const stale = yield* service
        .write({
          scope: { type: "environment" },
          text: "Use npm.",
          expectedUpdatedAt: first.entry.updatedAt,
        })
        .pipe(Effect.flip);
      assert.strictEqual(stale.reason, "conflict");

      const removed = yield* service.write({ scope: { type: "project", projectId }, text: " \n" });
      assert.deepEqual([removed.entry.text, removed.entry.updatedAt], ["", null]);

      // Every landed save tells readers its scope; the conflicting one changed nothing.
      const environment = { type: "environment" };
      const project = { type: "project", projectId };
      assert.deepEqual(
        Array.from(yield* changes.pipe(Stream.take(4), Stream.runCollect)),
        [environment, project, environment, project].map((scope) => ({ scope })),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("warns about oversized text but saves it, up to the wire's limit", () =>
    Effect.gen(function* () {
      const service = yield* InstructionsService.InstructionsService;
      const saved = yield* service.write({
        scope: { type: "environment" },
        text: "x".repeat(INSTRUCTIONS_WARN_BYTES + 1),
      });
      assert.isTrue(saved.oversized);
      assert.strictEqual(saved.entry.bytes, INSTRUCTIONS_WARN_BYTES + 1);
      // An append past the limit would leave text that no Settings save could carry back.
      yield* service.write({
        scope: { type: "environment" },
        text: "x".repeat(INSTRUCTIONS_MAX_BYTES - 4),
      });
      const appended = yield* service
        .append({ scope: { type: "environment" }, text: "Use pnpm." })
        .pipe(Effect.flip);
      assert.strictEqual(appended.reason, "too_large");
      assert.strictEqual((yield* service.read({})).environment.bytes, INSTRUCTIONS_MAX_BYTES - 4);
      yield* service.write({ scope: { type: "environment" }, text: "" });
    }),
  );

  it.effect("appends a paragraph once", () =>
    Effect.gen(function* () {
      const service = yield* InstructionsService.InstructionsService;
      const projectId = ProjectId.make("project:append");
      yield* seedProject(projectId, "Append");
      const scope = { type: "project" as const, projectId };
      yield* service.append({ scope, text: "Use pnpm." });
      yield* service.append({ scope, text: "  Run lint before commits.  " });
      const again = yield* service.append({ scope, text: "Use pnpm." });
      assert.strictEqual(again.entry.text, "Use pnpm.\n\nRun lint before commits.");
    }),
  );

  it.effect("resolves the environment and project text with the project's title", () =>
    Effect.gen(function* () {
      const service = yield* InstructionsService.InstructionsService;
      const projectId = ProjectId.make("project:resolve");
      yield* seedProject(projectId, "Resolver");
      assert.isNull(yield* service.resolve({ projectId }));
      yield* service.write({ scope: { type: "environment" }, text: "Use pnpm." });
      yield* service.write({ scope: { type: "project", projectId }, text: "Be brief." });
      assert.strictEqual(
        (yield* service.resolve({ projectId }))?.body,
        "## Environment\nUse pnpm.\n\n## Project: Resolver\nBe brief.",
      );
      assert.strictEqual(
        (yield* service.resolve({ projectId: null }))?.body,
        "## Environment\nUse pnpm.",
      );
      // Plugins' rules come from the caller's context when the service was built without them.
      const withRules = yield* service.resolve({ projectId: null }).pipe(
        Effect.provideService(InstructionsService.InstructionRuleSource, {
          rules: () => Effect.succeed([{ origin: "lint-plugin", text: "Run lint." }]),
        }),
      );
      assert.include(withRules?.body, "### lint-plugin\nRun lint.");
      yield* service.write({ scope: { type: "environment" }, text: "" });
    }),
  );

  it.effect("re-sends after compaction, /clear and rollback, and not otherwise", () =>
    Effect.gen(function* () {
      const service = yield* InstructionsService.InstructionsService;
      const sql = yield* SqlClient.SqlClient;
      yield* service.write({ scope: { type: "environment" }, text: "Use pnpm." });
      const metrics = recordingSink();
      const plan = () =>
        service
          .planDelivery({ projectId: null, providerThread })
          .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, metrics.api));

      const first = yield* plan();
      assert.strictEqual(first.plan.type, "send");
      assert.include(first.standing, "Use pnpm.");

      yield* seedRun({ runId: "run:1", ordinal: 1 });
      yield* service.recordDelivery({
        threadId,
        runId: RunId.make("run:1"),
        providerThread,
        hash: first.plan.type === "send" ? first.plan.hash : "",
        sentAt: DateTime.makeUnsafe("2026-12-01T10:00:00.000Z"),
      });
      assert.strictEqual((yield* plan()).plan.type, "none");
      yield* sql`ALTER TABLE agent_instruction_deliveries RENAME TO deliveries_away`;
      yield* Effect.flip(plan());
      yield* sql`ALTER TABLE deliveries_away RENAME TO agent_instruction_deliveries`;
      assert.deepStrictEqual(metrics.sent, [
        {
          name: "instructions.delivery",
          attributes: { provider: "claudeAgent", outcome: "sent", oversize: "false" },
        },
        { name: "context.bytes", attributes: { provider: "claudeAgent", part: "instructions" } },
        {
          name: "instructions.delivery",
          attributes: { provider: "claudeAgent", outcome: "unchanged", oversize: "false" },
        },
        {
          name: "instructions.delivery",
          attributes: { provider: "claudeAgent", outcome: "failed" },
        },
      ]);

      // A compaction in a later run drops the block from context.
      yield* seedRun({ runId: "run:2", ordinal: 2 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, provider_thread_id, ordinal, type, status, updated_at, payload_json
        ) VALUES ('item:compact', ${threadId}, 'run:2', 'provider-thread:main', 1, 'compaction', 'completed', '2026-12-01', '{}')
      `;
      assert.strictEqual((yield* plan()).plan.type, "send");
      // One that failed or was cancelled left the history as it was.
      for (const status of ["failed", "cancelled"]) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = ${status} WHERE turn_item_id = 'item:compact'`;
        assert.strictEqual((yield* plan()).plan.type, "none");
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed' WHERE turn_item_id = 'item:compact'`;
      // One whose provider restated the block keeps it.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"instructionsRestated":true}' WHERE turn_item_id = 'item:compact'`;
      assert.strictEqual((yield* plan()).plan.type, "none");
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:compact'`;
      assert.strictEqual((yield* plan()).plan.type, "none");
      // A compaction the provider reported with no turn item: one before the prompt went out
      // left the block in, one after it did not.
      const compactedAt = (at: string) => sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, provider, status, updated_at, payload_json
        ) VALUES ('provider-thread:main', ${threadId}, 'antigravity', 'idle', ${at},
          json_object('nativeMetadata', json_object('compactedAt', ${at})))
        ON CONFLICT (provider_thread_id) DO UPDATE SET payload_json = excluded.payload_json
      `;
      yield* compactedAt("2026-12-01T09:59:59.999Z");
      assert.strictEqual((yield* plan()).plan.type, "none");
      yield* compactedAt("2026-12-01T10:00:00.000Z");
      assert.strictEqual((yield* plan()).plan.type, "send");
      yield* compactedAt("2026-12-01T11:30:00.000Z");
      assert.strictEqual((yield* plan()).plan.type, "send");
      yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = 'provider-thread:main'`;
      assert.strictEqual((yield* plan()).plan.type, "none");

      // A fresh-context run that never started does not clear; one that started does.
      yield* seedRun({ runId: "run:3", ordinal: 3, freshContext: true, started: false });
      assert.strictEqual((yield* plan()).plan.type, "none");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:3'`;
      yield* seedRun({ runId: "run:3", ordinal: 3, freshContext: true });
      assert.strictEqual((yield* plan()).plan.type, "send");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'run:3'`;

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run:1'`;
      assert.strictEqual((yield* plan()).plan.type, "send");
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'run:1'`;

      // The provider dropped the run's last turn before recording its prompt: nothing landed.
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json
        ) VALUES ('attempt:1', ${threadId}, 'run:1', 1, 'node:1', 'claude', 'provider-thread:main', 'completed', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json
        ) VALUES ('provider-turn:1', ${threadId}, 'provider-thread:main', 'node:1', 'attempt:1', 1, 'completed', '{"promptDropped":true}')
      `;
      assert.strictEqual((yield* plan()).plan.type, "send");
      // A later turn of the same run that was delivered carried it.
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns (
          provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json
        ) VALUES ('provider-turn:2', ${threadId}, 'provider-thread:main', 'node:1', 'attempt:1', 2, 'completed', '{}')
      `;
      assert.strictEqual((yield* plan()).plan.type, "none");
      // A turn with no prompt gets only the standing block, whatever was delivered.
      const promptless = yield* service.planDelivery({
        projectId: null,
        providerThread,
        prompted: false,
      });
      assert.deepEqual(
        [promptless.plan.type, promptless.standing.includes("Use pnpm.")],
        ["none", true],
      );

      // Removing the text revokes it in the conversation that saw it, once.
      yield* service.write({ scope: { type: "environment" }, text: "" });
      const revoked = yield* plan();
      assert.deepEqual([revoked.plan.type, revoked.standing], ["send", ""]);
      assert.isTrue((yield* service.prepareTurn({ threadId, projectId: null })).mayDeliver);
      assert.isFalse(
        (yield* service.prepareTurn({ threadId: ThreadId.make("thread:other"), projectId: null }))
          .mayDeliver,
      );

      // A native fork's first turn holds the source's block in the history it copied.
      const held = yield* service.heldDelivery(providerThread);
      assert.deepEqual(held, {
        hash: first.plan.type === "send" ? first.plan.hash : "",
        runId: RunId.make("run:1"),
      });
      const fork = {
        ...providerThread,
        id: ProviderThreadId.make("provider-thread:fork"),
        nativeThreadRef: { nativeId: "native-fork" },
      } as OrchestrationV2ProviderThread;
      const inherited = held?.hash;
      const planFork = () =>
        service.planDelivery({ projectId: null, providerThread: fork, inherited });
      const forkTurn = yield* service.prepareTurn({
        threadId: ThreadId.make("thread:fork"),
        projectId: null,
        inherited,
      });
      assert.isTrue(forkTurn.mayDeliver);
      assert.strictEqual((yield* planFork()).plan.type, "send");
      yield* service.write({ scope: { type: "environment" }, text: "Use pnpm." });
      assert.strictEqual((yield* planFork()).plan.type, "none");
      yield* service.write({ scope: { type: "environment" }, text: "Use bun." });
      const edited = (yield* planFork()).plan;
      assert.include(edited.type === "send" ? edited.block : "", "These replace");
      yield* service.write({ scope: { type: "environment" }, text: "" });
    }),
  );

  it.effect(
    "reads, writes, resolves, and fans out legacy changes for 4-tier shared/repo scopes",
    () =>
      Effect.gen(function* () {
        const service = yield* InstructionsService.InstructionsService;
        const bindings = yield* RepoBindings.RepoBindingRepository;
        const projectId = ProjectId.make("project:four-tier");
        yield* seedProject(projectId, "FourTier");
        const unbound = yield* service
          .writeShared({ scope: { type: "repo", projectId }, text: "Repo rule." })
          .pipe(Effect.flip);
        assert.strictEqual(unbound.reason, "not_bound");

        yield* bindings.bind({
          projectId,
          repoScopeKey: "github.com/aislopware/onicode",
          boundVia: "clone",
        });

        const changes = yield* service.subscribeChanges;
        yield* service.write({ scope: { type: "environment" }, text: "Machine rule." });
        yield* service.write({ scope: { type: "project", projectId }, text: "Checkout rule." });
        const sharedRes = yield* service.writeShared({
          scope: { type: "shared" },
          text: "All machines rule.",
        });
        assert.strictEqual(sharedRes.entry.text, "All machines rule.");
        const repoRes = yield* service.writeShared({
          scope: { type: "repo", projectId },
          text: "Repo rule.",
        });
        assert.strictEqual(repoRes.entry.text, "Repo rule.");

        const fullRead = yield* service.read({ projectId });
        assert.strictEqual(fullRead.shared?.text, "All machines rule.");
        assert.strictEqual(fullRead.repo?.text, "Repo rule.");
        assert.strictEqual(fullRead.repoScopeKey, "github.com/aislopware/onicode");

        const resolved = yield* service.resolve({ projectId });
        assert.strictEqual(
          resolved?.body,
          [
            "## All machines\nAll machines rule.",
            "## Environment\nMachine rule.",
            "## Repository: github.com/aislopware/onicode\nRepo rule.",
            "## Project: FourTier\nCheckout rule.",
          ].join("\n\n"),
        );

        const applied = yield* service.applySyncedInstruction({
          scope: "repo",
          repoScopeKey: "github.com/aislopware/onicode",
          text: "Updated repo rule.",
        });
        assert.isTrue(applied.changed);
        assert.strictEqual(applied.previousText, "Repo rule.");

        const emitted = Array.from(yield* changes.pipe(Stream.take(5), Stream.runCollect));
        assert.deepEqual(emitted, [
          { scope: { type: "environment" } },
          { scope: { type: "project", projectId } },
          { scope: { type: "environment" } },
          { scope: { type: "project", projectId } },
          { scope: { type: "project", projectId } },
        ]);

        yield* service.applySyncedInstruction({ scope: "shared", text: "" });
        yield* service.applySyncedInstruction({
          scope: "repo",
          repoScopeKey: "github.com/aislopware/onicode",
          text: "",
        });
        yield* service.write({ scope: { type: "environment" }, text: "" });
        yield* service.write({ scope: { type: "project", projectId }, text: "" });
      }).pipe(Effect.scoped),
  );
});
