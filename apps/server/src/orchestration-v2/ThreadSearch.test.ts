import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
  IssueTrackerKind,
  type ThreadIssueLink,
  type ThreadLinkedPullRequest,
} from "@onicode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import { withoutWebhookUrlToken } from "../scheduledTasks/webhookUrlToken.ts";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { serializeAssistantCitation } from "@onicode/shared/assistantCitations";
import { EXACT_PHRASE_GAP, PHRASE_WORD_ACCENTS } from "@onicode/shared/paletteSearch";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { rebuildMessageSearch } from "./messageSearchIndex.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSearch from "./ThreadSearch.ts";
import { plainSearchText, readableSearchText } from "./messageSearchIndex.ts";
import { resolveSearchThreadInput } from "../ws.ts";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const thread = (
  threadId: ThreadId,
  projectId: ProjectId,
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly subagentOf?: ThreadId;
    readonly sideChatOf?: ThreadId;
    readonly workflowStep?: boolean;
    readonly delegatedFrom?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
    };
    readonly departed?: boolean;
    readonly createdBy?: "user" | "agent" | "system";
    readonly title?: string;
    readonly settledAt?: DateTime.Utc;
    readonly linkedPullRequest?: ThreadLinkedPullRequest;
    readonly branchPullRequest?: ThreadLinkedPullRequest;
    readonly issues?: ReadonlyArray<ThreadIssueLink>;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: overrides.createdBy ?? "user",
    creationSource: overrides.createdBy === "agent" ? "mcp" : "web",
    id: threadId,
    projectId,
    title: overrides.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: overrides.linkedPullRequest ?? null,
    branchPullRequest: overrides.branchPullRequest ?? null,
    ...(overrides.issues === undefined ? {} : { issues: overrides.issues }),
    activeProviderThreadId: null,
    ...(overrides.delegatedFrom === undefined ? {} : { delegatedFrom: overrides.delegatedFrom }),
    ...(overrides.departed === true
      ? {
          handoff: {
            handoffId: "handoff-1",
            state: "departed" as const,
            environmentId: EnvironmentId.make("env-target"),
            label: "Target",
            threadId: ThreadId.make(`moved:${threadId}`),
          },
        }
      : {}),
    lineage: overrides.subagentOf
      ? {
          parentThreadId: overrides.subagentOf,
          relationshipToParent: "subagent",
          rootThreadId: overrides.subagentOf,
        }
      : overrides.sideChatOf
        ? {
            parentThreadId: overrides.sideChatOf,
            relationshipToParent: "fork",
            rootThreadId: overrides.sideChatOf,
            sideChat: true,
          }
        : {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
            ...(overrides.workflowStep === true ? { workflowStep: true } : {}),
          },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
    settledOverride: overrides.settledAt === undefined ? null : "settled",
    settledAt: overrides.settledAt ?? null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const message = (
  threadId: ThreadId,
  id: string,
  role: "user" | "assistant" | "system",
  text: string,
  options: {
    readonly minute?: number;
    readonly streaming?: boolean;
    readonly createdBy?: "user" | "agent";
    readonly runId?: RunId;
    readonly scheduledTaskId?: string;
  } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(options.minute ?? 1),
  payload: {
    createdBy: options.createdBy ?? (role === "user" ? "user" : "agent"),
    creationSource: role === "user" ? "web" : "provider",
    ...(options.scheduledTaskId === undefined
      ? {}
      : { scheduledTaskId: ScheduledTaskId.make(options.scheduledTaskId) }),
    id: MessageId.make(id),
    threadId,
    runId: options.runId ?? null,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: options.streaming ?? false,
    createdAt: at(options.minute ?? 1),
    updatedAt: at(options.minute ?? 1),
  },
});

// The prefix and suffix are hidden selection context, not text the reader sees.
const quote = serializeAssistantCitation({
  version: 1,
  environmentId: EnvironmentId.make("environment:local"),
  threadId: ThreadId.make("thread:quoted"),
  messageId: MessageId.make("quoted-answer"),
  text: "A lighthouse guides ships safely through the darkness.",
  comment: "what are you talking about",
  start: 0,
  end: 54,
  prefix: "beacon01",
  suffix: "harbor",
});

it.layer(layerTest)("ThreadSearch", (it) => {
  it.effect("reads the newest hits without sorting all of them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const match of ['"needle"', null]) {
        for (const beforeRowid of [undefined, 500]) {
          const plan = yield* sql<{
            readonly detail: string;
          }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match, substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]", ...(beforeRowid === undefined ? {} : { beforeRowid }) })}`;
          assert.isFalse(
            plan.some((row) => row.detail.includes("TEMP B-TREE")),
            plan.map((row) => row.detail).join("\n"),
          );
          if (match !== null) {
            assert.lengthOf(
              plan.filter((row) =>
                row.detail.startsWith("SEARCH messages USING INTEGER PRIMARY KEY"),
              ),
              1,
              plan.map((row) => row.detail).join("\n"),
            );
          }
          // A cancelled run can hold tens of thousands of items; scanning them per hit took 50 s.
          assert.isTrue(
            plan.some(
              (row) =>
                row.detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx") &&
                row.detail.includes("<expr>=?"),
            ),
            plan.map((row) => row.detail).join("\n"),
          );
        }
      }
    }),
  );

  it.effect("reads only the scoped projects' threads through the project index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match: '"needle"', substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: '["project"]', excludedThreadIds: "[]" })}`;
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_project_updated_idx"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );
    }),
  );

  it.effect("reads unscoped eligible threads through the active shell index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* sql<{
        readonly detail: string;
      }>`EXPLAIN QUERY PLAN ${ThreadSearch.messageHitsQuery(sql, { match: '"needle"', substrings: "[]", shortSpellings: "[]", hitLimit: 2000, projectIds: null, excludedThreadIds: "[]" })}`;
      assert.isTrue(
        plan.some((row) =>
          row.detail.includes("orchestration_v2_projection_threads_active_shell_idx"),
        ),
        plan.map((row) => row.detail).join("\n"),
      );

      // Older settled title search must reject rows on indexed settled and lineage columns
      // before SQLite reads the table row and parses payload_json.
      const olderSettled = yield* sql<{
        readonly opcode: string;
        readonly p1: number;
        readonly p3: number;
      }>`EXPLAIN ${ThreadSearch.olderSettledTitleCandidatesQuery(sql, { before: "2026-06-01T00:00:00.000Z", projectIds: null })}`;
      const seekIndex = olderSettled.findIndex((row) => row.opcode === "DeferredSeek");
      assert.isAtLeast(seekIndex, 0);
      const seek = olderSettled[seekIndex]!;
      const tableReadIndex = olderSettled.findIndex(
        (row, index) => index > seekIndex && row.opcode === "Column" && row.p1 === seek.p3,
      );
      const indexReadsBeforeTable = olderSettled
        .slice(seekIndex + 1, tableReadIndex)
        .filter((row) => row.opcode === "Column" && row.p1 === seek.p1);
      assert.isAtLeast(indexReadsBeforeTable.length, 4);
    }),
  );

  it.effect("returns one finished user or assistant match per active thread", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search");
      const deletedProject = ProjectId.make("project:search-deleted");
      yield* createProject(project);
      yield* createProject(deletedProject);
      yield* Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
        projects.apply({
          sequence: 0,
          eventId: EventId.make("deleted:project"),
          aggregateKind: "project",
          aggregateId: deletedProject,
          occurredAt: DateTime.formatIso(at(2)),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.deleted",
          payload: { projectId: deletedProject, deletedAt: DateTime.formatIso(at(2)) },
        }),
      );

      const both = ThreadId.make("thread:both");
      const assistantOnly = ThreadId.make("thread:assistant");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(both, project),
        message(both, "both-assistant", "assistant", "needle from the answer", { minute: 3 }),
        message(both, "both-user-old", "user", "older needle question", { minute: 1 }),
        message(both, "both-user-new", "user", "newer needle question", { minute: 2 }),
        thread(assistantOnly, project),
        message(assistantOnly, "assistant-only", "assistant", "needle in an answer"),
        message(assistantOnly, "assistant-streaming", "user", "needle still typing", {
          streaming: true,
        }),
        message(assistantOnly, "assistant-system", "system", "needle system prompt"),
        thread(ThreadId.make("thread:archived"), project, { archivedAt: at(1) }),
        message(ThreadId.make("thread:archived"), "archived", "user", "needle archived"),
        thread(ThreadId.make("thread:deleted"), project, { deletedAt: at(1) }),
        message(ThreadId.make("thread:deleted"), "deleted", "user", "needle deleted"),
        thread(ThreadId.make("thread:orphaned"), deletedProject),
        message(ThreadId.make("thread:orphaned"), "orphaned", "user", "needle orphaned"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const result = yield* search.search({ query: "NEEDLE", limit: 20 });
      assert.deepEqual(
        result.matches
          .map((match) => [match.threadId, match.source, match.snippet, match.messageId])
          .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          [assistantOnly, "assistant", "needle in an answer", "assistant-only"],
          [both, "user", "newer needle question", "both-user-new"],
        ],
      );
      assert.lengthOf((yield* search.search({ query: "needle", limit: 1 })).matches, 1);
      assert.deepEqual((yield* search.search({ query: "ne%le" })).matches, []);
    }),
  );

  it.effect("recalls archived and subagent threads beside indexed ones, never deleted ones", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:recall");
      const other = ProjectId.make("project:recall-other");
      yield* createProject(project);
      yield* createProject(other);
      const live = ThreadId.make("thread:recall-live");
      const archived = ThreadId.make("thread:recall-archived");
      const subagent = ThreadId.make("thread:recall-subagent");
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        thread(live, project, { title: "Live" }),
        message(live, "recall-live", "user", "Release cadence is weekly"),
        thread(archived, project, { title: "Archived", archivedAt: at(5) }),
        message(archived, "recall-archived-old", "user", "release notes", { minute: 1 }),
        message(archived, "recall-archived", "assistant", "The release cadence moved to Tuesday", {
          minute: 2,
        }),
        message(archived, "recall-archived-system", "system", "release cadence system"),
        thread(subagent, project, { title: "Child", subagentOf: live }),
        message(subagent, "recall-subagent", "assistant", "Checked the RELEASE cadence doc"),
        thread(ThreadId.make("thread:recall-deleted"), project, { deletedAt: at(5) }),
        message(
          ThreadId.make("thread:recall-deleted"),
          "recall-deleted",
          "user",
          "release cadence",
        ),
        thread(ThreadId.make("thread:recall-other"), other, { archivedAt: at(5) }),
        message(ThreadId.make("thread:recall-other"), "recall-other", "user", "release cadence"),
      ];
      yield* Effect.forEach(events, projections.apply, { discard: true });

      const hits = yield* search.recall({
        query: "release cadence",
        projectIds: [project],
        limit: 10,
      });
      assert.deepEqual(
        hits
          .map((hit) => [hit.threadId, hit.title, hit.hidden, hit.snippet])
          .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
        [
          [archived, "Archived", true, "The release cadence moved to Tuesday"],
          [live, "Live", false, "Release cadence is weekly"],
          [subagent, "Child", true, "Checked the RELEASE cadence doc"],
        ],
      );
      assert.deepEqual(yield* search.recall({ query: "x", projectIds: [project], limit: 10 }), []);
      // An agent's descriptive query: no message holds every word, so threads holding the most
      // of them come back, and one holding a single word does not.
      assert.deepEqual(
        (yield* search.recall({
          query: "weekly release cadence policy decision",
          projectIds: [project],
          limit: 10,
        })).map((hit) => hit.threadId),
        [live, archived, subagent],
      );
      assert.deepEqual(
        yield* search.recall({
          query: '"release cadence policy"',
          projectIds: [project],
          limit: 10,
        }),
        [],
      );
      // Hidden threads fold case outside ASCII and accents as the index does.
      const accented = ThreadId.make("thread:recall-accented");
      yield* Effect.forEach(
        [
          thread(accented, project, { title: "Accented", archivedAt: at(5) }),
          message(accented, "recall-accented", "user", "Überweisung im Café fehlgeschlagen"),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        (yield* search.recall({ query: "überweisung cafe", projectIds: [project], limit: 10 })).map(
          (hit) => [hit.threadId, hit.hidden],
        ),
        [[accented, true]],
      );

      const sql = yield* SqlClient.SqlClient;
      const recalled = () =>
        search
          .recall({ query: "release cadence", projectIds: [project], limit: 10 })
          .pipe(Effect.map((found) => found.some((hit) => hit.threadId === subagent)));
      const addNewer = (from: number, to: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'recall-subagent-newer-' || i, ${subagent}, 'assistant', 0,
          ${DateTime.formatIso(at(9))}, ${DateTime.formatIso(at(9))}, json_object('text', 'unrelated')
        FROM n
      `;
      yield* addNewer(1, 49);
      assert.isTrue(yield* recalled());
      yield* addNewer(50, 50);
      assert.isFalse(yield* recalled());
    }),
  );

  it.effect(
    "recalls the old answer to a question that recent threads share common words with",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:recall-question");
        yield* createProject(project);
        const answer = ThreadId.make("thread:recall-answer");
        const crash = ThreadId.make("thread:recall-crash");
        const busy = ThreadId.make("thread:recall-busy");
        const asking = ThreadId.make("thread:recall-asking");
        const askingChild = ThreadId.make("thread:recall-asking-child");
        const askingSibling = ThreadId.make("thread:recall-asking-sibling");
        const question =
          "What did we decide about the retry policy for outgoing Brightbank webhook deliveries?";
        yield* Effect.forEach(
          [
            // Only the title names the webhooks.
            thread(answer, project, { title: "Outgoing webhooks to Brightbank" }),
            message(
              answer,
              "recall-answer",
              "assistant",
              "Brightbank deliveries retry 5 times with exponential backoff, decided with Minh.",
              { minute: 1 },
            ),
            thread(crash, project, { title: "Worker crash" }),
            message(crash, "recall-crash", "assistant", "The Brightbank retry worker crashed.", {
              minute: 2,
            }),
            ...Array.from({ length: 40 }, (_, index) => {
              const chatter = ThreadId.make(`thread:recall-chatter-${index}`);
              return [
                thread(chatter, project),
                message(
                  chatter,
                  `recall-chatter-${index}`,
                  "user",
                  "What did we decide about the release notes for the dashboard?",
                  { minute: 10 + index },
                ),
              ];
            }).flat(),
            thread(busy, project, { title: "Busy" }),
            thread(asking, project),
            message(asking, "recall-asking", "user", question, { minute: 55 }),
            thread(askingChild, project, { subagentOf: asking }),
            message(askingChild, "recall-asking-child", "user", `Find out: ${question}`, {
              minute: 56,
            }),
            thread(askingSibling, project, { subagentOf: asking }),
            message(askingSibling, "recall-asking-sibling", "user", `Also check: ${question}`, {
              minute: 57,
            }),
          ],
          projections.apply,
          { discard: true },
        );
        const recalled = (query: string, callerThreadId?: ThreadId) =>
          search
            .recall({ query, projectIds: [project], limit: 5, callerThreadId })
            .pipe(Effect.map((hits) => hits.map((hit) => hit.threadId)));
        assert.deepEqual(yield* recalled(question), [
          asking,
          askingSibling,
          askingChild,
          answer,
          crash,
        ]);
        // The asking thread and its subagents restate the question; they are not past answers,
        // whichever of them asks.
        assert.deepEqual(yield* recalled(question, asking), [answer, crash]);
        assert.deepEqual(yield* recalled(question, askingChild), [answer, crash]);
        // At real size the project's own words are common, and the rarest words are ones no past
        // message holds: an inflection, or a word only the asking thread used.
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
          INSERT INTO orchestration_v2_projection_messages
            (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
          SELECT 'recall-busy-' || i, ${busy}, 'assistant', 0,
            ${DateTime.formatIso(at(58))}, ${DateTime.formatIso(at(58))},
            json_object('text', 'Brightbank webhook log ' || i)
          FROM n
        `;
        assert.deepEqual(yield* recalled("Brightbank webhook retries", asking), [
          answer,
          crash,
          busy,
        ]);
        // The title's webhooks put the answer above the newer crash.
        assert.deepEqual(yield* recalled("Brightbank webhook retry policy", asking), [
          answer,
          crash,
          busy,
        ]);
      }),
  );

  it.effect("recalls an archived thread past a chatty subagent, webhook tokens withheld", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:recall-hidden");
      yield* createProject(project);
      const parent = ThreadId.make("thread:recall-hidden-parent");
      const chatty = ThreadId.make("thread:recall-chatty");
      const archived = ThreadId.make("thread:recall-payouts");
      yield* Effect.forEach(
        [
          thread(parent, project),
          thread(chatty, project, { subagentOf: parent }),
          thread(archived, project, { archivedAt: at(5) }),
          message(
            archived,
            "recall-payouts",
            "assistant",
            `Duplicate payouts came from the retry worker: https://oni.example/api/hooks/task-1/${"a".repeat(43)}`,
          ),
        ],
        projections.apply,
        { discard: true },
      );
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 45)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'recall-chatty-' || i, ${chatty}, 'assistant', 0,
          ${DateTime.formatIso(at(9))}, ${DateTime.formatIso(at(9))},
          json_object('text', 'Checked payouts batch ' || i)
        FROM n
      `;
      const hits = yield* search.recall({ query: "payouts", projectIds: [project], limit: 10 });
      assert.deepEqual(
        hits.map((hit) => hit.threadId),
        [archived, chatty],
      );
      assert.equal(
        hits[0]?.snippet,
        "Duplicate payouts came from the retry worker: https://oni.example/api/hooks/task-1/[withheld]",
      );
    }),
  );

  it.effect(
    "demotes auxiliary threads by 0.85 without demoting archived user threads, emits memory.recall.hit, and keeps ranking transitive",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:recall-demotion");
        yield* createProject(project);

        const mainThread = ThreadId.make("thread:demote-main");
        const archivedThread = ThreadId.make("thread:demote-archived");
        const subagentThread = ThreadId.make("thread:demote-subagent");
        const delegatedThread = ThreadId.make("thread:demote-delegated");
        const strongSubagent = ThreadId.make("thread:demote-strong-subagent");

        yield* Effect.forEach(
          [
            thread(mainThread, project, { title: "Main" }),
            message(mainThread, "dm-main", "user", "quokka migration checklist", { minute: 1 }),
            thread(archivedThread, project, { title: "Archived", archivedAt: at(10) }),
            message(archivedThread, "dm-archived", "assistant", "quokka migration checklist", {
              minute: 3,
            }),
            thread(subagentThread, project, { title: "Subagent", subagentOf: mainThread }),
            message(subagentThread, "dm-subagent", "assistant", "quokka migration checklist", {
              minute: 5,
            }),
            thread(delegatedThread, project, {
              title: "Delegated",
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: mainThread,
                title: "Main",
              },
            }),
            message(delegatedThread, "dm-delegated", "assistant", "quokka migration checklist", {
              minute: 6,
            }),
            thread(strongSubagent, project, { title: "Strong subagent", subagentOf: mainThread }),
            message(
              strongSubagent,
              "dm-strong",
              "assistant",
              "quokka migration checklist rollback runbook",
              { minute: 2 },
            ),
          ],
          projections.apply,
          { discard: true },
        );

        const metricCounts: Array<{
          readonly name: string;
          readonly value: number;
          readonly attributes: Record<string, string>;
        }> = [];
        const sink: FeatureMetrics.SentryMetricsApi = {
          count: (name, value, { attributes }) => metricCounts.push({ name, value, attributes }),
          distribution: () => {},
        };

        // Archived user thread is NOT demoted (beats older main on recency); newer auxiliary threads
        // are demoted below both main and archived.
        const equalHits = yield* search
          .recall({ query: "quokka migration checklist", projectIds: [project], limit: 10 })
          .pipe(Effect.provideService(FeatureMetrics.FeatureMetricSink, sink));
        assert.deepEqual(
          equalHits.map((hit) => [hit.threadId, hit.hidden, hit.kind]),
          [
            [archivedThread, true, "archived"],
            [mainThread, false, "main"],
            [delegatedThread, true, "auxiliary"],
            [subagentThread, true, "auxiliary"],
            [strongSubagent, true, "auxiliary"],
          ],
        );
        assert.deepEqual(metricCounts, [
          { name: "memory.recall.hit", value: 1, attributes: { kind: "main" } },
          { name: "memory.recall.hit", value: 1, attributes: { kind: "archived" } },
          { name: "memory.recall.hit", value: 3, attributes: { kind: "auxiliary" } },
        ]);

        // Auxiliary threads are never filtered out: a genuinely stronger match still wins.
        const strongHits = yield* search.recall({
          query: "quokka migration checklist rollback runbook",
          projectIds: [project],
          limit: 10,
        });
        assert.equal(strongHits[0]?.threadId, strongSubagent);
        assert.equal(strongHits[0]?.kind, "auxiliary");

        // Multiplicative 0.85 scaling is strictly transitive across every input permutation.
        const baseCandidates: ReadonlyArray<ThreadSearch.RecallCandidate> = [
          {
            threadId: ThreadId.make("t-a"),
            projectId: project,
            title: "A",
            source: "assistant",
            text: "alpha beta",
            messageCreatedAt: "2026-09-27T00:01:00.000Z",
            hidden: false,
            kind: "main",
          },
          {
            threadId: ThreadId.make("t-b"),
            projectId: project,
            title: "B",
            source: "assistant",
            text: "alpha beta",
            messageCreatedAt: "2026-09-27T00:02:00.000Z",
            hidden: true,
            kind: "archived",
          },
          {
            threadId: ThreadId.make("t-c"),
            projectId: project,
            title: "C",
            source: "assistant",
            text: "alpha beta",
            messageCreatedAt: "2026-09-27T00:09:00.000Z",
            hidden: true,
            kind: "auxiliary",
          },
        ];
        const perms = [
          [0, 1, 2],
          [0, 2, 1],
          [1, 0, 2],
          [1, 2, 0],
          [2, 0, 1],
          [2, 1, 0],
        ] as const;
        for (const perm of perms) {
          const ordered = ThreadSearch.rankRecall({
            query: "alpha beta",
            candidates: perm.map((index) => baseCandidates[index]!),
            frequency: null,
            limit: 10,
          });
          assert.deepEqual(
            ordered.map((hit) => hit.threadId),
            [ThreadId.make("t-b"), ThreadId.make("t-a"), ThreadId.make("t-c")],
          );
        }
      }),
  );

  it.effect(
    "classifies archived threads as archived (no 0.85 auxiliary demotion) even when auxiliary markers are present",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:recall-archived-priority");
        yield* createProject(project);

        const mainThread = ThreadId.make("thread:arch-prio-main");
        const archivedSubagent = ThreadId.make("thread:arch-prio-subagent");
        const archivedDelegated = ThreadId.make("thread:arch-prio-delegated");
        const liveSubagent = ThreadId.make("thread:arch-prio-live-subagent");

        yield* Effect.forEach(
          [
            thread(mainThread, project, { title: "Main" }),
            message(mainThread, "ap-main", "user", "capybara deploy checklist", { minute: 1 }),
            thread(archivedSubagent, project, {
              title: "Archived Subagent",
              subagentOf: mainThread,
              archivedAt: at(10),
            }),
            message(archivedSubagent, "ap-arch-sub", "assistant", "capybara deploy checklist", {
              minute: 3,
            }),
            thread(archivedDelegated, project, {
              title: "Archived Delegated",
              archivedAt: at(11),
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: mainThread,
                title: "Main",
              },
            }),
            message(archivedDelegated, "ap-arch-del", "assistant", "capybara deploy checklist", {
              minute: 4,
            }),
            thread(liveSubagent, project, {
              title: "Live Subagent",
              subagentOf: mainThread,
            }),
            message(liveSubagent, "ap-live-sub", "assistant", "capybara deploy checklist", {
              minute: 8,
            }),
          ],
          projections.apply,
          { discard: true },
        );

        const hits = yield* search.recall({
          query: "capybara deploy checklist",
          projectIds: [project],
          limit: 10,
        });

        // Archived threads with auxiliary markers classify as "archived" and beat older main on
        // recency without the 0.85 auxiliary demotion, while the newer non-archived subagent is
        // classified as "auxiliary" and demoted below all of them.
        assert.deepEqual(
          hits.map((hit) => [hit.threadId, hit.hidden, hit.kind]),
          [
            [archivedDelegated, true, "archived"],
            [archivedSubagent, true, "archived"],
            [mainThread, false, "main"],
            [liveSubagent, true, "auxiliary"],
          ],
        );
      }),
  );

  it.effect("matches the readable text of quotes and their comments", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation");
      const threadId = ThreadId.make("thread:citation");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(threadId, project),
          message(threadId, "citation", "user", `${quote} quiet silver lantern`),
        ],
        projections.apply,
        { discard: true },
      );
      const snippets = (query: string) =>
        Effect.map(search.search({ query }), (result) =>
          result.matches
            .filter((match) => match.threadId === threadId)
            .map((match) => match.snippet),
        );

      const readable =
        "A lighthouse guides ships safely through the darkness. Comment: what are you talking about quiet silver lantern";
      assert.deepEqual(yield* snippets("what are you talking about"), [
        `…${readable.slice(readable.indexOf("the darkness"))}`,
      ]);
      assert.deepEqual(yield* snippets("ships safely through"), [readable]);
      assert.deepEqual(yield* snippets("beacon01"), []);
      assert.deepEqual(yield* snippets("harbor"), []);

      yield* projections.apply(message(threadId, "citation", "user", "quiet silver lantern"));
      assert.deepEqual(yield* snippets("what are you talking about"), []);
      assert.deepEqual(yield* snippets("lantern"), ["quiet silver lantern"]);
    }),
  );

  it.effect("finds accented, CJK, and apostrophe words of a quote through the index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-citation-index");
      const threadId = ThreadId.make("thread:citation-index");
      // The stored link percent-encodes these words; the index must hold them as they read.
      const encodedQuote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:quoted"),
        messageId: MessageId.make("quoted-answer"),
        text: "The kittiwake's résumé mentions 灯台の光 twice.",
        comment: "naïve question в логах",
        start: 0,
        end: 44,
        prefix: "",
        suffix: "",
      });
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "citation-index", "user", encodedQuote)],
        projections.apply,
        { discard: true },
      );
      const index = yield* sql`
        SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
      `;
      assert.lengthOf(index, 1);
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      for (const query of [
        "kittiwake's",
        "kittiwake’s",
        "résumé",
        "灯台の光",
        "naïve",
        "логах в",
      ]) {
        assert.deepEqual(yield* threadIds(query), [threadId], query);
      }
      yield* projections.apply(message(threadId, "latin-accents", "user", "try eko sale"));
      assert.deepEqual(yield* threadIds('"ẹ\u0301ko sale"'), [threadId]);

      // `onicode doctor` rebuilds the index after VACUUM; quotes must still read.
      yield* rebuildMessageSearch(sql);
      assert.deepEqual(yield* threadIds("résumé"), [threadId]);

      yield* projections.apply(message(threadId, "citation-index", "user", "plain words"));
      assert.deepEqual(yield* threadIds("résumé"), []);
      assert.deepEqual(yield* threadIds("plain"), [threadId]);
    }),
  );

  it.effect("keeps Indic and Thai vowel signs intact through indexed message search", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-vowel-signs");
      const prefixThread = ThreadId.make("thread:vowel-signs-prefix");
      const quotedThread = ThreadId.make("thread:vowel-signs-quoted");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(prefixThread, project),
          thread(quotedThread, project),
          message(prefixThread, "hindi-prefix", "user", "बातचीत अबत"),
          message(prefixThread, "thai-prefix", "user", "กินข้าว อกน"),
          message(quotedThread, "hindi-quoted-false", "user", "बत करो बातचीत"),
        ],
        projections.apply,
        { discard: true },
      );
      const snippets = (threadId: ThreadId, query: string) =>
        Effect.map(search.search({ query }), (result) =>
          result.matches
            .filter((match) => match.threadId === threadId)
            .map((match) => match.snippet),
        );

      assert.deepEqual(yield* snippets(prefixThread, "बात"), ["बातचीत अबत"]);
      assert.deepEqual(yield* snippets(prefixThread, "กิน"), ["กินข้าว อกน"]);
      assert.deepEqual(yield* snippets(quotedThread, '"बात करो"'), []);
    }),
  );

  it.effect("indexes a message when it finishes streaming and follows later edits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-sync");
      const threadId = ThreadId.make("thread:sync");
      yield* createProject(project);
      yield* projections.apply(thread(threadId, project));
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

      yield* projections.apply(
        message(threadId, "sync", "assistant", "streaming draft", { streaming: true }),
      );
      assert.deepEqual(yield* threadIds("draft"), []);

      yield* projections.apply(message(threadId, "sync", "assistant", "finished answer"));
      assert.deepEqual(yield* threadIds("finished"), [threadId]);

      yield* projections.apply(message(threadId, "sync", "assistant", "edited reply"));
      assert.deepEqual(yield* threadIds("finished"), []);
      assert.deepEqual(yield* threadIds("edited"), [threadId]);
    }),
  );

  it.effect("matches inside identifiers and skips hidden threads and short tokens", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:search-tokens");
      const parent = ThreadId.make("thread:tokens-parent");
      const subagent = ThreadId.make("thread:tokens-subagent");
      const sideChat = ThreadId.make("thread:tokens-side-chat");
      const step = ThreadId.make("thread:tokens-workflow-step");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "parent", "user", "Rename ThreadSearchService before shipping"),
          message(
            parent,
            "webhook",
            "assistant",
            "Point the sender at https://box.example.ts.net/api/hooks/scheduled-task%3Agrebe/wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY123 from src/api/hooks/users/useUsers.ts, or the workflow at /api/hooks/workflow%3Agrebe/0f8fad5b-d9cb-469f-a165-70867728950e.",
          ),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "subagent", "assistant", "ThreadSearchService renamed"),
          thread(sideChat, project, { sideChatOf: parent, title: "ThreadSearchService question" }),
          message(sideChat, "side-chat", "user", "Why rename ThreadSearchService?"),
          thread(step, project, { workflowStep: true, title: "fix: rename ThreadSearchService" }),
          message(step, "workflow-step", "user", "Rename ThreadSearchService."),
        ],
        projections.apply,
        { discard: true },
      );

      const result = yield* search.search({ query: "search servi" });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.snippet]),
        [[parent, "Rename ThreadSearchService before shipping"]],
      );
      // A webhook URL's token is withheld from the snippet, and the token is not searchable.
      const webhook = (yield* search.search({ query: "grebe" })).matches[0]?.snippet ?? "";
      assert.include(webhook, "scheduled-task%3Agrebe/[withheld]");
      assert.notInclude(webhook, "wJalrXUtnFEMI");
      assert.include(webhook, "workflow%3Agrebe/[withheld].");
      assert.deepEqual((yield* search.search({ query: "wJalrXUtnFEMI" })).matches, []);
      // A source path under api/hooks is not a webhook URL.
      assert.lengthOf((yield* search.search({ query: "useUsers" })).matches, 1);
      // "ab" alone cannot use the index; with a longer token it narrows the hits.
      assert.deepEqual((yield* search.search({ query: "ab" })).matches, []);
      assert.lengthOf((yield* search.search({ query: "renam be" })).matches, 1);
      assert.lengthOf((yield* search.search({ query: "renam ab" })).matches, 0);
    }),
  );

  it.effect(
    "withholds webhook tokens across percent-encoded suffixes, malformed escapes, and JSON-escaped slashes",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:search-webhook-escapes");
        const target = ThreadId.make("thread:search-webhook-escapes");
        const token = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY123";
        const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";

        assert.equal(
          withoutWebhookUrlToken(`https://oni.example/api/hooks/task-1/${token}%22`),
          "https://oni.example/api/hooks/task-1/[withheld]%22",
        );
        assert.equal(
          withoutWebhookUrlToken(`https://oni.example/api/hooks/task-1/${token}%0Acurl`),
          "https://oni.example/api/hooks/task-1/[withheld]%0Acurl",
        );
        assert.equal(
          withoutWebhookUrlToken(`https://oni.example/api/hooks/task-1/${token}%FF`),
          "https://oni.example/api/hooks/task-1/[withheld]%FF",
        );
        assert.equal(
          withoutWebhookUrlToken(`https://oni.example/api/hooks/task-1/${uuid}%22`),
          "https://oni.example/api/hooks/task-1/[withheld]%22",
        );

        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(target, project),
            message(
              target,
              "escaped-webhook",
              "assistant",
              `{"url":"https:\\/\\/oni.example\\/api\\/hooks\\/escaped-task\\/${token}%22"}`,
            ),
          ],
          projections.apply,
          { discard: true },
        );
        const snippet = (yield* search.search({ query: "escaped-task" })).matches[0]?.snippet ?? "";
        assert.include(snippet, "escaped-task\\/[withheld]%22");
        assert.notInclude(snippet, "wJalrXUtnFEMI");
        assert.deepEqual((yield* search.search({ query: "wJalrXUtnFEMI" })).matches, []);
      }),
  );

  it.effect("indexes neither subagent messages nor rewrites that keep the text", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:search-index-writes");
      const parent = ThreadId.make("thread:index-parent");
      const subagent = ThreadId.make("thread:index-subagent");
      const remoteDelegate = ThreadId.make("thread:index-remote-delegate");
      const workflowStep = ThreadId.make("thread:index-workflow-step");
      const departed = ThreadId.make("thread:index-departed");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          message(parent, "index-parent", "assistant", "parent answer"),
          thread(subagent, project, { subagentOf: parent }),
          message(subagent, "index-subagent", "assistant", "subagent answer"),
          thread(remoteDelegate, project, {
            delegatedFrom: {
              environmentId: EnvironmentId.make("env-origin"),
              threadId: parent,
              title: "Parent",
            },
          }),
          message(remoteDelegate, "index-remote-delegate", "assistant", "remote delegate answer"),
          thread(workflowStep, project, { workflowStep: true }),
          message(workflowStep, "index-workflow-step", "assistant", "workflow step answer"),
          thread(departed, project, { departed: true }),
          message(departed, "index-departed", "assistant", "departed answer"),
        ],
        projections.apply,
        { discard: true },
      );
      const indexedThreads = sql<{ readonly threadId: string }>`
        SELECT messages.thread_id AS "threadId"
        FROM orchestration_v2_message_search AS search
        INNER JOIN orchestration_v2_projection_messages AS messages
          ON messages.rowid = search.rowid
        WHERE messages.thread_id IN (${parent}, ${subagent}, ${remoteDelegate}, ${workflowStep}, ${departed})
      `.pipe(Effect.map((rows) => rows.map((row) => row.threadId)));
      assert.deepEqual(yield* indexedThreads, [parent]);

      // Archiving removes the thread from FTS5; unarchiving restores it.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = '2026-09-27T02:00:00.000Z'
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, []);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET archived_at = NULL
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, [parent]);

      // Soft-deleting and departing via payload_json also fire the narrowed FTS triggers.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET deleted_at = '2026-09-27T02:05:00.000Z'
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, []);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET deleted_at = NULL
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, [parent]);

      const [parentRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${parent}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.handoff', json('{"state":"departed"}'))
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, []);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${parentRow!.payload_json}
        WHERE thread_id = ${parent}
      `;
      assert.deepEqual(yield* indexedThreads, [parent]);

      // total_changes counts trigger writes, so 1 means the index was untouched.
      const changes = sql<{ readonly n: number }>`SELECT total_changes() AS n`.pipe(
        Effect.map(([row]) => row?.n ?? 0),
      );
      const beforeTouch = yield* changes;
      yield* ProjectionStore.writeThreadTouches(
        sql,
        new Map([[parent, "2026-09-27T03:00:00.000Z"]]),
      );
      assert.strictEqual((yield* changes) - beforeTouch, 1);
      assert.deepEqual(yield* indexedThreads, [parent]);

      const before = yield* changes;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.updatedAt', '2026-09-27T01:00:00.000Z')
        WHERE message_id = 'index-parent'
      `;
      assert.strictEqual((yield* changes) - before, 1);
      assert.deepEqual(yield* indexedThreads, [parent]);
    }),
  );

  it.effect(
    "excludes remote delegates, workflow steps, and departed moves from message and title search",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const project = ProjectId.make("project:search-excluded-kinds");
        const listed = ThreadId.make("thread:listed-pelican");
        const delegate = ThreadId.make("thread:delegate-pelican");
        const workflow = ThreadId.make("thread:workflow-pelican");
        const departed = ThreadId.make("thread:departed-pelican");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(listed, project, { title: "Pelican rollout" }),
            message(listed, "listed-pelican", "assistant", "pelican payload ready"),
            thread(delegate, project, {
              title: "Pelican rollout",
              delegatedFrom: {
                environmentId: EnvironmentId.make("env-origin"),
                threadId: listed,
                title: "Pelican rollout",
              },
            }),
            message(delegate, "delegate-pelican", "assistant", "pelican payload ready"),
            thread(workflow, project, { title: "Pelican step", workflowStep: true }),
            message(workflow, "workflow-pelican", "assistant", "pelican payload ready"),
            thread(departed, project, { title: "Pelican rollout", departed: true }),
            message(departed, "departed-pelican", "assistant", "pelican payload ready"),
          ],
          projections.apply,
          { discard: true },
        );
        assert.deepEqual(
          (yield* search.search({ query: "pelican" })).matches.map((m) => m.threadId),
          [listed],
        );
        assert.deepEqual(
          (yield* search.searchThreads({ query: "pelican" })).matches.map((m) => m.threadId),
          [listed],
        );
      }),
  );

  it.effect("demotes untouched user-created scheduled threads below normal threads", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:scheduled-demotion");
      const regular = ThreadId.make("thread:regular-plover");
      const scheduled = ThreadId.make("thread:scheduled-plover");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(regular, project),
          message(regular, "regular-plover", "assistant", "We updated plover routing.", {
            minute: 2,
          }),
          // User-created scheduled task stamps createdBy: "user" + scheduledTaskId on prompt.
          thread(scheduled, project, { createdBy: "user" }),
          message(scheduled, "sched-prompt", "user", "Run nightly check", {
            minute: 5,
            createdBy: "user",
            scheduledTaskId: "task-nightly",
          }),
          message(scheduled, "sched-plover", "assistant", "Nightly plover check passed.", {
            minute: 6,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "plover" });
      assert.deepEqual(
        matches.map((m) => m.threadId),
        [regular, scheduled],
      );
    }),
  );
});

it.layer(layerTest)("ThreadSearch filters before it ranks", (it) => {
  it.effect("orders message matches by when they were written, not by row order", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:written");
      yield* createProject(project);
      const recent = ThreadId.make("thread:written-recent");
      const imported = ThreadId.make("thread:written-imported");
      // An imported history lands after newer messages in row order.
      yield* Effect.forEach(
        [
          thread(recent, project),
          message(recent, "written-recent", "user", "kestrel deploy notes", { minute: 30 }),
          thread(imported, project),
          message(imported, "written-imported", "user", "kestrel deploy notes", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "kestrel" });
      assert.deepEqual(
        matches.map((match) => match.threadId),
        [recent, imported],
      );
    }),
  );

  it.effect("ranks a thread about the word above a passing mention", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:about");
      yield* createProject(project);
      const about = ThreadId.make("thread:about-osprey");
      const mention = ThreadId.make("thread:mention-osprey");
      yield* Effect.forEach(
        [
          thread(about, project),
          ...Array.from({ length: 12 }, (_, index) =>
            message(about, `about-osprey-${index}`, "assistant", `osprey step ${index}`, {
              minute: 2,
            }),
          ),
          thread(mention, project),
          message(mention, "mention-osprey", "user", "also check osprey", { minute: 5 }),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "osprey" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [about, 12],
          [mention, 1],
        ],
      );
    }),
  );

  it.effect("counts a thread's hits at its best match only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:best-hits");
      yield* createProject(project);
      const clarks = ThreadId.make("thread:clarks");
      const larks = ThreadId.make("thread:lark-many");
      yield* Effect.forEach(
        [
          thread(clarks, project),
          message(clarks, "clarks-lark", "user", "Lark once", { minute: 3 }),
          ...Array.from({ length: 31 }, (_, index) =>
            message(clarks, `clarks-${index}`, "assistant", "Clark the plan", { minute: 3 }),
          ),
          thread(larks, project),
          ...Array.from({ length: 8 }, (_, index) =>
            message(larks, `lark-many-${index}`, "assistant", "Lark again", { minute: 3 }),
          ),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "lark" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.hits]),
        [
          [larks, 8],
          [clarks, 1],
        ],
      );
    }),
  );

  it.effect("finds a visible match behind hundreds of hidden or narrower hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:crowded");
      const parent = ThreadId.make("thread:crowded-parent");
      const subagent = ThreadId.make("thread:crowded-subagent");
      const older = ThreadId.make("thread:crowded-older");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(parent, project),
          thread(subagent, project, { subagentOf: parent }),
          thread(older, project),
          ...Array.from({ length: 450 }, (_, index) =>
            message(subagent, `subagent-${index}`, "assistant", "needle needle"),
          ),
          ...Array.from({ length: 450 }, (_, index) =>
            message(older, `older-${index}`, "assistant", "pnpm 11 pnpm"),
          ),
          message(parent, "parent-needle", "user", "a needle in a long haystack of other words"),
          // Agent-written notices in user messages are not indexed, so they never read as "You".
          message(older, "older-notice", "user", "needle update from a watched pull request", {
            createdBy: "agent",
          }),
          message(parent, "parent-pnpm", "user", "moved the repo to pnpm 12 today"),
        ],
        projections.apply,
        { discard: true },
      );

      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds("needle"), [parent]);
      assert.deepEqual(yield* threadIds("pnpm 12"), [parent]);
    }),
  );

  it.effect("finds a query in double quotes only where its words are together", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:exact");
      const together = ThreadId.make("thread:exact-together");
      const wrapped = ThreadId.make("thread:exact-wrapped");
      const apart = ThreadId.make("thread:exact-apart");
      const apartText = `missing notes. ${"Other words. ".repeat(8)}The osprey files`;
      // Wrapped as far apart as the matcher accepts, with marks the index keeps: it must
      // still read it.
      const wrappedText = ["still missing", "osprey", "files"].join(
        `${"\u0338".repeat(PHRASE_WORD_ACCENTS)}\n${" ".repeat(EXACT_PHRASE_GAP - 1)}`,
      );
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(together, project),
          message(together, "exact-together", "user", "the Missing osprey files turned up"),
          message(together, "exact-short-word", "user", "an osprey is back"),
          thread(wrapped, project),
          message(wrapped, "exact-wrapped", "assistant", wrappedText),
          thread(apart, project),
          message(apart, "exact-apart", "user", apartText),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.sameMembers(yield* threadIds("missing osprey files"), [together, wrapped, apart]);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
      // Newer messages with the words apart, or close but not together, do not hide the phrase:
      // the first would fill the candidates the index reads, the second the hits it returns.
      const addNewer = (id: string, text: string, count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT ${id} || i, ${apart}, 'user', 0,
          ${DateTime.formatIso(at(5))}, ${DateTime.formatIso(at(5))}, json_object('text', ${text})
        FROM n
      `;
      yield* addNewer("exact-close:", "missing the osprey files", 2000);
      // Nor when the index can read only one of the phrase's words.
      assert.sameMembers(yield* threadIds('"osprey is"'), [together]);
      yield* addNewer("exact-apart:", apartText, 10_000);
      assert.sameMembers(yield* threadIds('"missing osprey files"'), [together, wrapped]);
    }),
  );

  it.effect("keeps a thread picked for the query when the limit cuts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const busy = ThreadId.make("thread:plover-busy");
      const picked = ThreadId.make("thread:plover-picked");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(busy, project),
          message(busy, "plover-1", "user", "plover notes", { minute: 3 }),
          message(busy, "plover-2", "user", "more plover notes", { minute: 4 }),
          thread(picked, project),
          message(picked, "plover-old", "user", "one plover mention", { minute: 1 }),
        ],
        projections.apply,
        { discard: true },
      );
      const threadIds = () =>
        search
          .search({ query: "plover", limit: 1 })
          .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      assert.deepEqual(yield* threadIds(), [busy]);
      // A pick at time 0 would read as no pick.
      yield* TestClock.adjust("1 day");
      const at = DateTime.toEpochMillis(yield* DateTime.now);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.opens', json(${JSON.stringify({
          openedAt: at,
          score: 1,
          picks: [{ query: "plover", at }],
        })}))
        WHERE thread_id = ${picked}
      `;
      assert.deepEqual(yield* threadIds(), [picked]);
    }),
  );

  it.effect("leaves out answers in their question card and turns the thread hides", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:answers");
      const asked = ThreadId.make("thread:answers");
      const rewound = ThreadId.make("thread:rewound");
      const queued = ThreadId.make("thread:queued");
      const stopped = ThreadId.make("thread:stopped");
      const recovered = ThreadId.make("thread:recovered");
      const restarted = ThreadId.make("thread:restarted");
      const run = (owner: ThreadId, status: "rolled_back" | "cancelled", started = true) =>
        ({
          id: EventId.make(`run:${owner}`),
          type: "run.created",
          threadId: owner,
          runId: RunId.make(`run:${owner}`),
          nodeId: NodeId.make(`node:${owner}`),
          providerInstanceId,
          occurredAt: at(2),
          payload: {
            id: RunId.make(`run:${owner}`),
            threadId: owner,
            ordinal: 1,
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make(`${owner}:prompt`),
            rootNodeId: NodeId.make(`node:${owner}`),
            activeAttemptId: null,
            status,
            requestedAt: at(1),
            startedAt: started ? at(1) : null,
            completedAt: at(2),
            checkpointId: null,
            contextHandoffId: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const shown = (owner: ThreadId, id: string, as: "turn_start" | "queued_turn" | "reply") =>
        ({
          id: EventId.make(`item:${id}`),
          type: "turn-item.updated",
          threadId: owner,
          occurredAt: at(2),
          payload: {
            id: TurnItemId.make(id),
            threadId: owner,
            runId: RunId.make(`run:${owner}`),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: at(1),
            completedAt: at(1),
            updatedAt: at(1),
            messageId: MessageId.make(id),
            text: "",
            ...(as === "reply"
              ? { type: "assistant_message", streaming: false }
              : {
                  type: "user_message",
                  inputIntent: as,
                  attachments: [],
                  createdBy: "user",
                  creationSource: "web",
                }),
          },
        }) satisfies OrchestrationV2DomainEvent;
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(asked, project),
          message(asked, "async-answer:request-1", "user", "use the albatross drive"),
          thread(rewound, project),
          run(rewound, "rolled_back"),
          message(rewound, "rewound-reply", "assistant", "the albatross drive is ready", {
            runId: RunId.make(`run:${rewound}`),
          }),
          thread(queued, project),
          run(queued, "cancelled", false),
          message(queued, "queued-prompt", "user", "then mount the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          // A queued prompt usually has no item; an edited one has a queued item.
          message(queued, "requeued-prompt", "user", "then eject the albatross drive", {
            runId: RunId.make(`run:${queued}`),
          }),
          shown(queued, "requeued-prompt", "queued_turn"),
          // A stopped turn keeps its prompt and whatever the agent already said.
          thread(stopped, project),
          run(stopped, "cancelled"),
          message(stopped, "stopped-prompt", "user", "format the albatross drive", {
            runId: RunId.make(`run:${stopped}`),
          }),
          shown(stopped, "stopped-prompt", "turn_start"),
          thread(recovered, project),
          run(recovered, "cancelled"),
          message(recovered, "recovered-reply", "assistant", "the albatross drive is formatted", {
            runId: RunId.make(`run:${recovered}`),
          }),
          shown(recovered, "recovered-reply", "reply"),
          // A restart cancels a turn that already took its queued prompt.
          thread(restarted, project),
          run(restarted, "cancelled"),
          message(restarted, "delivered-prompt", "user", "then label the albatross drive", {
            runId: RunId.make(`run:${restarted}`),
          }),
          shown(restarted, "delivered-prompt", "queued_turn"),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        (yield* search.search({ query: "albatross" })).matches
          .map((match) => match.messageId)
          .sort(),
        [
          MessageId.make("delivered-prompt"),
          MessageId.make("recovered-reply"),
          MessageId.make("stopped-prompt"),
        ],
      );
    }),
  );

  it.effect("matches messages as they read, with links as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      const labeled = ThreadId.make("thread:heron-label");
      const addressOnly = ThreadId.make("thread:heron-address");
      const mention = ThreadId.make("thread:heron-mention");
      const escaped = ThreadId.make("thread:heron-escaped");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(labeled, project),
          message(labeled, "heron-label", "assistant", "See [the heron plan](https://x.dev/a) now"),
          thread(addressOnly, project),
          message(addressOnly, "heron-address", "user", "Read [this](https://heron.dev/b)"),
          thread(mention, project),
          message(
            mention,
            "heron-mention",
            "user",
            String.raw`Fix [\_\_init\_\_.py](pkg/__init__.py), [\_café\_.py](pkg/_caf%C3%A9_.py), [\~\~draft\~\~.md](./notes/~~draft~~.md), [&#91;TODO&#93;.md](notes/%5BTODO%5D.md), [&#91;&#91;...slug&#93;&#93;.tsx](app/%5B%5B...slug%5D%5D.tsx), [foo&#91;bar.md](notes/foo%5Bbar.md), and [\&#91;lit\&#93;.md](./notes/%26%2391;lit%26%2393;.md)`,
          ),
          thread(escaped, project),
          message(
            escaped,
            "heron-citations",
            "assistant",
            String.raw`Updated [posts.\$postId.tsx](<src/routes/posts.$postId.tsx#L12>) and [\[\[...path\]\].tsx](<src/pages/[[...path]].tsx#L1>)`,
          ),
          message(
            escaped,
            "heron-controls",
            "user",
            String.raw`See \[kept](https://esc.dev/x), [v1\.2 \#3](https://release.dev/n) and [\[fix\](retention)](oni-thread://v1/t2)`,
          ),
          message(
            escaped,
            "heron-badge",
            "user",
            String.raw`Open [![\_badge\_](https://img.example/badge-artwork.png)](https://docs.example/releases) now`,
          ),
          message(
            escaped,
            "heron-code",
            "user",
            "Open [\\_caption\\_ `[sample](literalneedle)` now](https://example.test/outerneedle).",
          ),
          message(
            escaped,
            "heron-code-cr",
            "user",
            "See [\\_first\\_ `one](https://example.test/firsthidden).\r\rSee [\\_secondparagraph\\_ `two](https://example.test/secondhidden).",
          ),
          message(
            escaped,
            "heron-nested-tails",
            "user",
            String.raw`Inspect [\_\_nested\_\_.py](https://example.test/Foo_(bar_(baz))) and [quoted-plan](https://example.test/double-hidden "say \"v2\"") now`,
          ),
          message(escaped, "heron-multiline-tail", "user", "Keep [c](https://x.dev/multi-kept\n)"),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.search({ query: "heron" });
      assert.deepEqual(
        matches.map((match) => [match.threadId, match.snippet]),
        [[labeled, "See the heron plan now"]],
      );
      for (const query of [
        "__init__.py",
        "_café_.py",
        "~~draft~~.md",
        "[TODO",
        "[TODO].md",
        "[[...slug]].tsx",
        "foo[bar.md",
        "&#91;lit&#93;.md",
      ]) {
        const mentions = yield* search.search({ query });
        assert.deepEqual(
          mentions.matches.map((match) => [match.threadId, match.snippet.includes(query)]),
          [[mention, true]],
        );
      }
      assert.deepEqual((yield* search.search({ query: "[lit" })).matches, []);
      for (const [query, expectedSnippetPart] of [
        ["posts.$postId.tsx", "posts.$postId.tsx"],
        ["[[...path]].tsx", "[[...path]].tsx"],
        ["esc.dev", String.raw`\[kept](https://esc.dev/x)`],
        ["retention", "[fix](retention)"],
        ["v1.2 #3", "v1.2 #3"],
        ["_badge_", "Open _badge_ now"],
        ["_caption_", "_caption_"],
        ["literalneedle", "[sample](literalneedle)"],
        ["_secondparagraph_", "_secondparagraph_"],
        ["__nested__.py", "Inspect __nested__.py and quoted-plan now"],
        ["multi-kept", "[c](https://x.dev/multi-kept )"],
      ] as const) {
        const hits = (yield* search.search({ query })).matches;
        assert.deepEqual(
          hits.map((match) => match.threadId),
          [escaped],
          query,
        );
        assert.isTrue(
          hits[0]!.snippet.includes(expectedSnippetPart),
          `${query}: expected ${hits[0]!.snippet} to include ${expectedSnippetPart}`,
        );
      }
      for (const hidden of [
        "src/pages",
        "src/routes",
        "oni-thread",
        "release.dev",
        "badge-artwork",
        "docs.example",
        "outerneedle",
        "firsthidden",
        "secondhidden",
        "bar_(baz)",
        "double-hidden",
      ]) {
        assert.deepEqual((yield* search.search({ query: hidden })).matches, [], hidden);
      }

      // A route file's brackets are escaped in its label too.
      const route = ThreadId.make("thread:heron-route");
      yield* Effect.forEach(
        [
          thread(route, project),
          message(
            route,
            "heron-route",
            "user",
            String.raw`Open [\[id\]\_edit.tsx](app/routes/%5Bid%5D_edit.tsx) for wrenfinch`,
          ),
        ],
        projections.apply,
        { discard: true },
      );
      for (const query of ["wrenfinch", "_edit.tsx", "[id]_edit.tsx"]) {
        const routes = yield* search.search({ query });
        assert.deepEqual(
          routes.matches.map((match) => [match.threadId, match.snippet]),
          [[route, "Open [id]_edit.tsx for wrenfinch"]],
        );
      }
    }),
  );

  it.effect("reads an escaped link label with a parenthesised address as its text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:dunlin");
      const linked = ThreadId.make("thread:dunlin-linked");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(linked, project),
          message(
            linked,
            "dunlin-linked",
            "user",
            "Open [\\_\\_dunlin\\_\\_.py](https://dunlin.dev/wiki/Dunlin_(bird)/sandpiper) now",
          ),
        ],
        projections.apply,
        { discard: true },
      );
      // The thread shows "Open __dunlin__.py now", so no part of the address can be found.
      assert.deepEqual((yield* search.search({ query: "sandpiper" })).matches, []);
      assert.deepEqual(
        (yield* search.search({ query: "__dunlin__" })).matches.map((match) => match.snippet),
        ["Open __dunlin__.py now"],
      );
    }),
  );

  it.effect("reads links with bracketed labels or parenthesised addresses as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:egret");
      const bracketed = ThreadId.make("thread:egret-bracketed");
      const parenthesised = ThreadId.make("thread:egret-parenthesised");
      const escaped = ThreadId.make("thread:egret-escaped");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(bracketed, project),
          message(
            bracketed,
            "egret-bracketed",
            "user",
            "Read [the [draft] plan](https://egret.dev/b)",
          ),
          thread(parenthesised, project),
          message(
            parenthesised,
            "egret-parenthesised",
            "assistant",
            "See [Egret](https://en.wikipedia.org/wiki/Egret_(bird)) today",
          ),
          thread(escaped, project),
          message(
            escaped,
            "egret-escaped",
            "user",
            "Open [Shoebill](https://egret.dev/a\\(bird) now",
          ),
        ],
        projections.apply,
        { discard: true },
      );
      // Each thread shows only the link text, so no address can be found.
      assert.deepEqual((yield* search.search({ query: "egret.dev" })).matches, []);
      assert.deepEqual((yield* search.search({ query: "bird" })).matches, []);
      assert.deepEqual(
        (yield* search.search({ query: "shoebill" })).matches.map((match) => match.snippet),
        ["Open Shoebill now"],
      );
      const { matches } = yield* search.search({ query: "egret" });
      assert.sameDeepMembers(
        matches.map((match) => [match.threadId, match.snippet]),
        [[parenthesised, "See Egret today"]],
      );
      assert.deepEqual(
        (yield* search.search({ query: "draft plan" })).matches.map((match) => match.snippet),
        ["Read the [draft] plan"],
      );
    }),
  );

  it.effect("reads links with angle-bracketed addresses or titles as their text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:bittern");
      const cited = ThreadId.make("thread:bittern-cited");
      const titled = ThreadId.make("thread:bittern-titled");
      const escaped = ThreadId.make("thread:bittern-escaped");
      const parenthesised = ThreadId.make("thread:bittern-parenthesised");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(cited, project),
          message(
            cited,
            "bittern-cited",
            "assistant",
            "Edited [notes.md](</Users/me/Bittern Notes/notes.md>) and ![](</tmp/Bittern Shots/a.png>)",
          ),
          thread(titled, project),
          message(
            titled,
            "bittern-titled",
            "user",
            'Read [the guide](https://x.dev/a "Bittern guide")',
          ),
          thread(escaped, project),
          message(
            escaped,
            "bittern-escaped",
            "assistant",
            "Open [\\_\\_wader\\_\\_.py](</Users/me/Bittern Notes/__wader__.py>) now",
          ),
          thread(parenthesised, project),
          message(
            parenthesised,
            "bittern-parenthesised",
            "user",
            "Deploy [the runbook](https://x.dev/a (Bittern runbook))",
          ),
        ],
        projections.apply,
        { discard: true },
      );
      // Each thread shows only the link text, so no address or title can be found.
      assert.deepEqual((yield* search.search({ query: "bittern" })).matches, []);
      assert.deepEqual(
        (yield* search.search({ query: "notes.md" })).matches.map((match) => match.snippet),
        ["Edited notes.md and"],
      );
      assert.deepEqual(
        (yield* search.search({ query: "guide" })).matches.map((match) => match.snippet),
        ["Read the guide"],
      );
      assert.deepEqual(
        (yield* search.search({ query: "__wader__" })).matches.map((match) => match.snippet),
        ["Open __wader__.py now"],
      );
      assert.deepEqual(
        (yield* search.search({ query: "runbook" })).matches.map((match) => match.snippet),
        ["Deploy the runbook"],
      );
    }),
  );

  it.effect("reads at most the newest 10,000 index hits, however many the filters drop", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:kestrel");
      const old = ThreadId.make("thread:kestrel-old");
      const busy = ThreadId.make("thread:kestrel-busy");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(old, project),
          message(old, "kestrel-old", "user", "kestrel ci is red"),
          thread(busy, project),
        ],
        projections.apply,
        { discard: true },
      );
      const insertBusy = (count: number) => sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'kestrel-busy-' || i, ${busy}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'kestrel packages')
        FROM n
      `;
      const threadIds = (query: string) =>
        search.search({ query }).pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));
      yield* insertBusy(9_999);
      assert.deepEqual(yield* threadIds("kestrel ci"), [old]);
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${busy}`;
      yield* insertBusy(10_000);
      assert.deepEqual(yield* threadIds("kestrel ci"), []);
    }),
  );
});

// A two-character CJK word is too short for the index, so it scans even with the index.

it.layer(layerTest)("ThreadSearch across scripts and without the index", (it) => {
  it.effect(
    "matches Korean, Japanese, and two-character Chinese words, and whole short words",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const search = yield* ThreadSearch.ThreadSearch;
        const sql = yield* SqlClient.SqlClient;
        const project = ProjectId.make("project:scripts");
        const threadId = ThreadId.make("thread:scripts");
        const drafts = ThreadId.make("thread:drafts");
        const addresses = ThreadId.make("thread:addresses");
        yield* createProject(project);
        yield* Effect.forEach(
          [
            thread(threadId, project),
            message(threadId, "korean", "user", "검색 기능을 고쳐 주세요"),
            message(threadId, "japanese", "user", "がんばって検索します"),
            message(threadId, "chinese", "user", "明天部署到生产环境"),
            message(threadId, "fts", "assistant", "the FTS index is ready"),
            thread(drafts, project),
            message(drafts, "drafts", "assistant", "saved two drafts and shifts"),
            message(threadId, "camel", "assistant", "Configure enableFTS today"),
            message(threadId, "accented", "user", "Review Résumé indexing"),
            thread(addresses, project),
            message(addresses, "addresses", "user", "This addresses Résumé indexing"),
          ],
          projections.apply,
          { discard: true },
        );
        const threadIds = (query: string) =>
          search
            .search({ query })
            .pipe(Effect.map(({ matches }) => matches.map((m) => m.threadId)));

        // Short words must start a word, which camelCase and accented words do.
        for (const query of ["검색 기능", "がんばって", "部署", "fts", "enable"]) {
          assert.deepEqual(yield* threadIds(query), [threadId], query);
        }
        // "res" inside "addresses" does not hide the accented word after it.
        assert.sameMembers(yield* threadIds("res"), [threadId, addresses]);
        // A two-character CJK word scans, and an accented word still finds its plain spelling.
        const resume = ThreadId.make("thread:resume");
        const decomposed = ThreadId.make("thread:decomposed");
        yield* Effect.forEach(
          [
            thread(resume, project),
            message(resume, "resume", "user", "Review resume 部署"),
            thread(decomposed, project),
            message(decomposed, "decomposed", "user", "Review re\u0301sume\u0301 部署"),
          ],
          projections.apply,
          { discard: true },
        );
        for (const query of ["résumé 部署", "resume 部署", "résumé"]) {
          assert.include(yield* threadIds(query), resume, query);
        }
        // The scan strips separate accents as the index does.
        assert.include(yield* threadIds("resume 部署"), decomposed);
        // A short word's plain letter still finds that letter written as an accented capital.
        const capitals = ThreadId.make("thread:capitals");
        yield* Effect.forEach(
          [thread(capitals, project), message(capitals, "capitals", "user", "Review résumé ÇÀ")],
          projections.apply,
          { discard: true },
        );
        assert.include(yield* threadIds("résumé ça"), capitals);
        // A short accented or stroke word finds its plain spelling and sibling accents.
        const latin = ThreadId.make("thread:latin");
        yield* Effect.forEach(
          [thread(latin, project), message(latin, "latin", "user", "Kestrel lo nè")],
          projections.apply,
          { discard: true },
        );
        for (const query of ["kestrel ło", "kestrel né"]) {
          assert.include(yield* threadIds(query), latin, query);
        }
        // A word beats the same letters inside a longer word, even in an older message.
        const trust = ThreadId.make("thread:trust");
        const rust = ThreadId.make("thread:rust");
        yield* Effect.forEach(
          [
            thread(rust, project),
            message(rust, "rust", "assistant", "Rust rewrite notes"),
            thread(trust, project),
            message(trust, "trust", "user", "We trust the build"),
          ],
          projections.apply,
          { discard: true },
        );
        const { matches } = yield* search.search({ query: "rust" });
        assert.deepEqual(
          matches.map((match) => [match.threadId, (match.quality ?? 1) <= 0.3]),
          [
            [rust, false],
            [trust, true],
          ],
        );
        const cyrillic = ThreadId.make("thread:cyrillic");
        yield* Effect.forEach(
          [
            thread(cyrillic, project),
            message(cyrillic, "cyrillic", "user", "Обновить ПОИСК ΟΔΥΣΣΕΑΣ"),
          ],
          projections.apply,
          { discard: true },
        );
        // Without the index (an SQLite build without FTS5 trigrams) search scans instead.
        yield* sql`DROP TABLE orchestration_v2_message_search`;
        assert.deepEqual(yield* threadIds("検索"), [threadId]);
        assert.deepEqual(yield* threadIds("fts"), [threadId]);
        // lower() folds only ASCII, so a scan still matches other scripts in any case.
        for (const query of ["обновить поиск", "οδυσσεας"]) {
          assert.deepEqual(yield* threadIds(query), [cyrillic], query);
        }
      }),
  );
});

it.layer(layerTest)("ThreadSearch.searchOlderSettled", (it) => {
  it.effect("returns older settled title matches in scope, then older message hits", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:kestrel");
      const other = ProjectId.make("project:kestrel-other");
      yield* createProject(project);
      yield* createProject(other);
      const id = (name: string) => ThreadId.make(`thread:kestrel-${name}`);
      const old = at(10);
      yield* Effect.forEach(
        [
          thread(id("old"), project, { title: "Kestrel nest", settledAt: old }),
          thread(id("recent"), project, { title: "Kestrel nest", settledAt: at(50) }),
          thread(id("open"), project, { title: "Kestrel nest" }),
          thread(id("child"), project, { title: "Kestrel nest", subagentOf: id("old") }),
          thread(id("step"), project, {
            title: "Kestrel nest",
            settledAt: old,
            workflowStep: true,
          }),
          thread(id("elsewhere"), other, { title: "Kestrel nest", settledAt: old }),
          thread(id("note"), project, { title: "Unrelated", settledAt: old }),
          thread(id("new-note"), project, { title: "Unrelated", settledAt: at(50) }),
          thread(id("archived"), project, {
            title: "Kestrel nest",
            settledAt: old,
            archivedAt: old,
          }),
          thread(id("archived-note"), project, {
            title: "Unrelated",
            settledAt: old,
            archivedAt: old,
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const before = DateTime.formatIso(at(30));
      const messageThreadIds = [
        id("new-note"),
        id("note"),
        id("archived-note"),
        id("old"),
        id("step"),
      ];
      assert.sameMembers(
        [...(yield* search.searchOlderSettled({ query: "kestrel", before, messageThreadIds }))],
        [id("old"), id("elsewhere"), id("note")],
      );
      // The scope applies to titles and message hits; message hits follow the titles in order.
      assert.deepEqual(
        yield* search.searchOlderSettled({
          query: "kestrel",
          before,
          projectIds: [project],
          messageThreadIds: [id("elsewhere"), ...messageThreadIds],
        }),
        [id("old"), id("note")],
      );
      // A palette also matches the environment's name.
      assert.include(
        yield* search.searchOlderSettled({
          query: "laptop unrelated",
          before,
          environmentLabel: "Laptop",
          messageThreadIds: [],
        }),
        id("note"),
      );
      // A thread linked to the issue a query names comes before one that only mentions it.
      yield* Effect.forEach(
        [
          thread(id("mentions-issue"), project, { title: "Kestrel 41 notes", settledAt: old }),
          thread(id("linked-issue"), project, {
            title: "Weekly notes",
            settledAt: old,
            issues: [
              {
                tracker: IssueTrackerKind.make("github"),
                host: "github.com",
                scope: "aislopware/onicode",
                key: "41",
                projectId: project,
                url: "https://github.com/aislopware/onicode/issues/41",
                source: "manual",
                linkedAt: DateTime.formatIso(old),
                displayKey: "#41",
                title: "Crash on start",
              },
            ],
          }),
        ],
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        yield* search.searchOlderSettled({ query: "#41", before, messageThreadIds: [] }),
        [id("linked-issue"), id("mentions-issue")],
      );
    }),
  );

  it.effect("returns every older message hit, which lists show in full", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:older-hits");
      yield* createProject(project);
      const ids = Array.from({ length: 8 }, (_, index) =>
        ThreadId.make(`thread:older-hit-${index}`),
      );
      yield* Effect.forEach(
        ids.map((id) => thread(id, project, { title: "Unrelated", settledAt: at(10) })),
        projections.apply,
        { discard: true },
      );
      assert.deepEqual(
        yield* search.searchOlderSettled({
          query: "plover",
          before: DateTime.formatIso(at(30)),
          messageThreadIds: ids,
        }),
        ids,
      );
    }),
  );

  it.effect("matches the branch and linked pull requests, like the palette", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      yield* createProject(project);
      const pullRequest = (number: number): ThreadLinkedPullRequest => ({
        projectId: project,
        repository: "acme/heron",
        number,
        url: `https://github.com/acme/heron/pull/${number}`,
      });
      const branch = ThreadId.make("thread:heron-branch");
      const linked = ThreadId.make("thread:heron-linked");
      yield* Effect.forEach(
        [
          thread(branch, project, {
            title: "Heron",
            settledAt: at(10),
            branchPullRequest: pullRequest(4101),
          }),
          thread(linked, project, {
            title: "Heron",
            settledAt: at(10),
            linkedPullRequest: pullRequest(4202),
          }),
        ],
        projections.apply,
        { discard: true },
      );
      const find = (query: string) =>
        search.searchOlderSettled({
          query,
          before: DateTime.formatIso(at(30)),
          messageThreadIds: [],
        });
      assert.deepEqual(yield* find("#4101"), [branch]);
      assert.deepEqual(yield* find("acme/heron#4202"), [linked]);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreadsWithOlderSettledRows", (it) => {
  it.effect("adds older settled rows to message hits, or alone for titles only", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:plover");
      const otherProject = ProjectId.make("project:plover-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const old = ThreadId.make("thread:plover-old");
      const recent = ThreadId.make("thread:plover-recent");
      yield* Effect.forEach(
        [
          thread(old, project, { title: "Plover nest", settledAt: at(10) }),
          thread(recent, project, { title: "Plover nest", settledAt: at(50) }),
          message(recent, "plover-note", "user", "a plover note", { minute: 2 }),
        ],
        projections.apply,
        { discard: true },
      );
      const run = (request: { readonly titlesOnly?: boolean }) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", olderSettledBefore: DateTime.formatIso(at(30)), ...request },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      const withMessages = yield* run({});
      assert.deepEqual(
        withMessages.matches.map((match) => match.threadId),
        [recent],
      );
      assert.equal(withMessages.snapshotSequence, 7);
      assert.deepEqual(
        withMessages.threads?.map((row) => row.id),
        [old],
      );
      const titles = yield* run({ titlesOnly: true });
      assert.deepEqual(titles.matches, []);
      assert.deepEqual(
        titles.threads?.map((row) => row.id),
        [old],
      );

      // A touch leaves payload_json byte-identical while older-settled title search overlays updated_at.
      const touchedAt = at(95);
      const [beforeOldRow] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${old}
      `;
      yield* ProjectionStore.writeThreadTouches(
        sql,
        new Map([[old, DateTime.formatIso(touchedAt)]]),
      );
      const [afterOldRow] = yield* sql<{
        readonly payload_json: string;
        readonly updated_at: string;
      }>`
        SELECT payload_json, updated_at FROM orchestration_v2_projection_threads WHERE thread_id = ${old}
      `;
      assert.strictEqual(afterOldRow?.payload_json, beforeOldRow?.payload_json);
      assert.strictEqual(afterOldRow?.updated_at, DateTime.formatIso(touchedAt));
      const touchedTitles = yield* run({ titlesOnly: true });
      assert.strictEqual(
        DateTime.formatIso(touchedTitles.threads![0]!.updatedAt),
        DateTime.formatIso(touchedAt),
      );
      const touchedTitleMatches = yield* search.searchThreads({ query: "plover", limit: 5 });
      assert.include(
        touchedTitleMatches.matches.map((match) => match.threadId),
        old,
      );
      yield* Effect.forEach(
        Array.from({ length: 50 }, (_, index) => {
          const other = ThreadId.make(`thread:plover-other-${index}`);
          return [
            thread(other, otherProject),
            message(other, `plover-other-${index}`, "user", "plover", { minute: 3 }),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const searchMessages = (projectIds?: ReadonlyArray<ProjectId>) =>
        ThreadSearch.searchThreadsWithOlderSettledRows({
          request: { query: "plover", ...(projectIds === undefined ? {} : { projectIds }) },
          search: search.search,
          searchOlderSettled: search.searchOlderSettled,
          sql,
          readThreads: (threadIds) =>
            projections.readShellSnapshot({ location: "active", threadIds }),
          latestSequence: Effect.succeed(7),
        });
      // Without the cut it is the plain message search.
      const unscoped = yield* searchMessages();
      assert.isUndefined(unscoped.threads);
      assert.lengthOf(unscoped.matches, 50);
      assert.notInclude(
        unscoped.matches.map((match) => match.threadId),
        recent,
      );
      assert.deepEqual(
        (yield* searchMessages([project])).matches.map((match) => match.threadId),
        [recent],
      );
      assert.deepEqual((yield* searchMessages([])).matches, []);
    }),
  );
});

it.layer(layerTest)("ThreadSearch.searchThreads", (it) => {
  it.effect("keeps room for a message-only thread behind many titled ones", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:message-slots");
      yield* createProject(project);
      const messageOnly = ThreadId.make("thread:petrel-message");
      yield* Effect.forEach(
        [
          thread(messageOnly, project, { title: "Unrelated" }),
          // The oldest message, so a cut taken before titles drop would lose it.
          message(messageOnly, "petrel-old", "user", "a petrel note", { minute: 1 }),
          ...Array.from({ length: 50 }, (_, index) => {
            const id = ThreadId.make(`thread:petrel-${index}`);
            return [
              thread(id, project, { title: `Petrel ${index}` }),
              message(id, `petrel-${index}`, "user", "petrel again", { minute: 2 }),
            ];
          }).flat(),
        ],
        projections.apply,
        { discard: true },
      );
      const { matches } = yield* search.searchThreads({ query: "petrel", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("keeps a better title match over a weaker one found by its messages", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:heron");
      yield* createProject(project);
      // Six titled threads that each also name the word in a message.
      yield* Effect.forEach(
        Array.from({ length: 6 }, (_, index) => {
          const id = ThreadId.make(`thread:heron-${index + 1}`);
          return [
            thread(id, project, { title: `Heron ${index + 1}` }),
            message(id, `heron-${index + 1}`, "user", "a heron sighting", { minute: 2 }),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const byTitle = (yield* search.searchThreads({ query: "heron", limit: 6 })).matches;
      assert.deepStrictEqual(
        byTitle.map((match) => match.source),
        Array.from({ length: 6 }, () => "title"),
      );
      const { matches } = yield* search.searchThreads({ query: "heron", limit: 5 });
      assert.deepStrictEqual(
        matches.map((match) => match.threadId),
        byTitle.slice(0, 5).map((match) => match.threadId),
      );
    }),
  );

  it.effect("leaves titled threads out before the hit limit", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:hit-limit");
      const messageOnly = ThreadId.make("thread:grebe-message");
      const titled = ThreadId.make("thread:grebe-titled");
      yield* createProject(project);
      yield* Effect.forEach(
        [
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "grebe-old", "user", "a grebe note", { minute: 1 }),
          thread(titled, project, { title: "Grebe" }),
        ],
        projections.apply,
        { discard: true },
      );
      // Newer hits than one read holds, all in the titled thread.
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        SELECT 'grebe-titled-' || i, ${titled}, 'assistant', 0, ${DateTime.formatIso(at(5))},
          ${DateTime.formatIso(at(5))}, json_object('text', 'grebe again')
        FROM n
      `;
      const { matches } = yield* search.searchThreads({ query: "grebe", limit: 5 });
      assert.include(
        matches.map((match) => match.threadId),
        messageOnly,
      );
    }),
  );

  it.effect("ranks title matches like the palette, then message matches, within one project", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const project = ProjectId.make("project:titles");
      const otherProject = ProjectId.make("project:titles-other");
      yield* createProject(project);
      yield* createProject(otherProject);
      const wordStart = ThreadId.make("thread:word-start");
      const midWord = ThreadId.make("thread:mid-word");
      const messageOnly = ThreadId.make("thread:message-only");
      const elsewhere = ThreadId.make("thread:elsewhere");
      yield* Effect.forEach(
        [
          thread(midWord, project, { title: "Fix oauth redirect" }),
          thread(wordStart, project, { title: "Clean up auth tokens" }),
          thread(messageOnly, project, { title: "Unrelated" }),
          message(messageOnly, "message-only", "user", "the auth flow broke again"),
          thread(elsewhere, otherProject, { title: "Auth everywhere" }),
        ],
        projections.apply,
        { discard: true },
      );

      // Stronger message hits in another project must not use up this project's limit.
      yield* Effect.forEach(
        Array.from({ length: 55 }, (_, index) => {
          const busy = ThreadId.make(`thread:elsewhere-${index}`);
          return [
            thread(busy, otherProject),
            message(busy, `elsewhere-${index}`, "user", "auth auth auth"),
          ];
        }).flat(),
        projections.apply,
        { discard: true },
      );
      const result = yield* search.searchThreads({ query: "auth", projectId: project, limit: 3 });
      assert.deepEqual(
        result.matches.map((match) => [match.threadId, match.source]),
        [
          [wordStart, "title"],
          [midWord, "title"],
          [messageOnly, "user"],
        ],
      );
      // With one slot, an exact title keeps it.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "auth", projectId: project, limit: 1 })).matches.map(
          (match) => match.threadId,
        ),
        [wordStart],
      );
      // Exact matching finds nothing, so one typo is forgiven.
      assert.deepEqual(
        (yield* search.searchThreads({ query: "tokesn", projectId: project })).matches.map(
          (match) => match.title,
        ),
        ["Clean up auth tokens"],
      );
    }),
  );
});

it.effect("starts snippets a few words before the match so one line shows it", () =>
  Effect.sync(() => {
    const snippet = (text: string, word: string) =>
      ThreadSearch.buildSearchSnippet(text, text.indexOf(word));
    const long = `${"lead ".repeat(60)}the NEEDLE sits here ${"tail ".repeat(60)}`;
    const cut = snippet(long, "NEEDLE");
    assert.isAtMost(cut.length, 240);
    assert.match(cut, /^…(lead ){2,4}the NEEDLE sits here/);
    assert.isTrue(cut.endsWith("…"));
    // Whitespace collapses only in the shown part, so the offset still lands.
    assert.match(snippet(`${"word\n\n  ".repeat(60)}un café`, "café"), /un café$/);
    // A cut never splits an emoji's surrogate pair.
    assert.notMatch(
      snippet(`x${"🚀".repeat(200)}needle`, "needle"),
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/,
    );
    assert.equal(snippet(`needle${" ".repeat(473)}🚀 tail`, "needle"), "needle 🚀…");
    assert.equal(snippet(`match${" ".repeat(474)}🇺🇸 🇫🇷 rest`, "match"), "match 🇺🇸…");
    assert.equal(snippet(`match${" ".repeat(470)}👨‍👩‍👧 rest`, "match"), "match 👨‍👩‍👧…");
    assert.equal(snippet(`needle${" ".repeat(473)}\r\n`, "needle"), "needle");
    // Nor before a mark or skin tone that would lose the character it belongs to.
    const thai = "ภาษาไทยเขียนต่อกันไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้";
    assert.equal(snippet(thai, "ค้นหา"), "…นไม่เว้นวรรคระหว่างคำนะค้นหาคำนี้");
    assert.equal(snippet(`${"👍🏽".repeat(10)}OKneedle`, "needle"), `…${"👍🏽".repeat(5)}OKneedle`);
    assert.equal(snippet("\u0301 needle", "needle"), "\u0301 needle");
    // Joined emoji and flags stay whole at either cut.
    assert.equal(snippet(`${"👩‍💻".repeat(10)}needle`, "needle"), `…${"👩‍💻".repeat(4)}needle`);
    assert.equal(snippet(`${"🇺🇸".repeat(10)}xyneedle`, "needle"), `…${"🇺🇸".repeat(5)}xyneedle`);
    assert.equal(snippet(`needle ${"👍🏽".repeat(100)}`, "needle"), `needle ${"👍🏽".repeat(57)}…`);
    assert.equal(snippet(`needle${" ".repeat(472)}👍🏽 tail`, "needle"), "needle 👍🏽…");
    assert.equal(snippet(`x${"👩‍💻".repeat(6)}--needle`, "needle"), `…${"👩‍💻".repeat(4)}--needle`);
    assert.equal(snippet(`start${"🇨🇦".repeat(8)}--needle`, "needle"), `…${"🇨🇦".repeat(5)}--needle`);
    assert.match(snippet(`${"\u0600".repeat(300)}needle`, "needle"), /needle/);
    // Nor after half a flag or a joined emoji, which would draw as a different character.
    const flagCut = snippet(`needle${"a".repeat(230)}🇧🇩 tail`, "needle");
    assert.equal(flagCut, `needle${"a".repeat(230)}…`);
    const familyCut = snippet(`needle${"a".repeat(228)}👨\u200d👩\u200d👧 tail`, "needle");
    assert.equal(familyCut, `needle${"a".repeat(228)}…`);
    // Emphasis and code marks go, as the thread shows the text.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Use **bold** and `code` here", 0),
      "Use bold and code here",
    );
    assert.equal(ThreadSearch.buildSearchSnippet("Call __init__ first", 0), "Call __init__ first");
    // Stars that are not a bold pair stay: in code, around spaces, or alone in a glob.
    assert.equal(
      ThreadSearch.buildSearchSnippet("Lint `src/**/*.ts` and **/*.tsx files", 0),
      "Lint src/**/*.ts and **/*.tsx files",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("Is `2**10` or 2 ** 10 slow, **really**?", 0),
      "Is 2**10 or 2 ** 10 slow, really?",
    );
    assert.equal(
      ThreadSearch.buildSearchSnippet("```py\nf(**kwargs)\n```\n\n**/a and **b**", 0),
      "py f(**kwargs) **/a and b",
    );
    // A bold span reaching past either end of the excerpt still loses its marks.
    const longBold = `**needle ${"important text ".repeat(40)}end**`;
    assert.match(snippet(longBold, "needle"), /^needle important text /);
    assert.equal(
      snippet(`Remember: **always run the formatter before the needle change** ok`, "needle"),
      "…formatter before the needle change ok",
    );
    assert.equal(
      snippet(`\`f(**a, ${"x".repeat(40)} needle **b)\` ok`, "needle"),
      "…needle **b) ok",
    );
    // Short text still moves a late match into view.
    assert.equal(snippet(`${"word ".repeat(20)}needle`, "needle"), "…word word word word needle");
  }),
);

it.effect("searches on the reader worker while the writer is busy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-thread-search-" });
    const layerFile = Layer.mergeAll(
      ThreadSearch.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ProjectStore.layer,
    ).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const search = yield* ThreadSearch.ThreadSearch;
      const sql = yield* SqlClient.SqlClient;
      const project = ProjectId.make("project:search-reader");
      const threadId = ThreadId.make("thread:reader");
      yield* createProject(project);
      yield* Effect.forEach(
        [thread(threadId, project), message(threadId, "reader", "user", "needle on the reader")],
        projections.apply,
        { discard: true },
      );

      const writerHeld = yield* Deferred.make<void>();
      const releaseWriter = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(writerHeld, undefined).pipe(
            Effect.andThen(Deferred.await(releaseWriter)),
          ),
        ),
      );
      yield* Deferred.await(writerHeld);
      const result = yield* search.search({ query: "needle" });
      yield* Deferred.succeed(releaseWriter, undefined);
      yield* Fiber.join(writer);

      assert.deepEqual(
        result.matches.map((match) => match.threadId),
        [threadId],
      );
    }).pipe(Effect.provide(layerFile));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolveSearchThreadInput picks worktree, project-root, or override skills and preserves explicit skills",
  () =>
    Effect.gen(function* () {
      const defaultProviderId = ProviderInstanceId.make("claudeAgent");
      const overrideProviderId = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make("project:search-skills");
      const worktreeThreadId = ThreadId.make("thread:search-skills-worktree");
      const rootThreadId = ThreadId.make("thread:search-skills-root");
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: defaultProviderId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "machine-skill",
              displayName: "Machine Skill",
              path: "/skills/machine/SKILL.md",
              enabled: true,
            },
          ],
          workspaceSnapshots: [
            {
              cwd: "/workspace/worktree-a",
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "worktree-skill",
                  displayName: "Worktree Skill",
                  path: "/workspace/worktree-a/.agents/skills/worktree-skill/SKILL.md",
                  enabled: true,
                },
              ],
            },
            {
              cwd: `/work/${projectId}`,
              checkedAt: "2026-11-05T00:00:00.000Z",
              slashCommands: [],
              skills: [
                {
                  name: "project-skill",
                  displayName: "Project Skill",
                  path: `/work/${projectId}/.agents/skills/project-skill/SKILL.md`,
                  enabled: true,
                },
              ],
            },
          ],
        },
        {
          instanceId: overrideProviderId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-05T00:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [
            {
              name: "codex-skill",
              displayName: "Codex Skill",
              path: "/skills/codex/SKILL.md",
              enabled: true,
            },
          ],
        },
      ];
      const testLayer = Layer.effect(
        ProviderRegistry.ProviderRegistry,
        Effect.map(ProviderRegistry.ProviderRegistry, (base) =>
          ProviderRegistry.ProviderRegistry.of({
            ...base,
            getProviders: Effect.succeed(providers),
          }),
        ),
      ).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "oni-search-skills-" })));

      yield* Effect.gen(function* () {
        yield* createProject(projectId);
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const makeThreadEvent = (id: ThreadId, worktreePath: string | null) => {
          const base = thread(id, projectId);
          if (base.type !== "thread.created") return base;
          return {
            ...base,
            providerInstanceId: defaultProviderId,
            payload: {
              ...base.payload,
              providerInstanceId: defaultProviderId,
              modelSelection: { instanceId: defaultProviderId, model: "claude-sonnet-4-5" },
              worktreePath,
            },
          };
        };
        yield* projections.apply(makeThreadEvent(worktreeThreadId, "/workspace/worktree-a"));
        yield* projections.apply(makeThreadEvent(rootThreadId, null));

        const fromWorktree = yield* resolveSearchThreadInput({
          threadId: worktreeThreadId,
          query: "Worktree Skill",
        });
        assert.deepEqual(fromWorktree.skills, [
          { name: "worktree-skill", displayName: "Worktree Skill" },
        ]);

        const fromProjectRoot = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          query: "Project Skill",
        });
        assert.deepEqual(fromProjectRoot.skills, [
          { name: "project-skill", displayName: "Project Skill" },
        ]);

        const fromOverrideProvider = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          providerInstanceId: overrideProviderId,
          query: "Codex Skill",
        });
        assert.deepEqual(fromOverrideProvider.skills, [
          { name: "codex-skill", displayName: "Codex Skill" },
        ]);

        const explicit = yield* resolveSearchThreadInput({
          threadId: rootThreadId,
          query: "Legacy",
          skills: [{ name: "legacy-skill", displayName: "Legacy Skill" }],
        });
        assert.deepEqual(explicit.skills, [{ name: "legacy-skill", displayName: "Legacy Skill" }]);
      }).pipe(Effect.provide(testLayer));
    }).pipe(Effect.scoped),
);

it("keeps bracketed source text intact and still resolves a trailing inline link", () => {
  const code = "const rows = [a[0], b[1]]; // [docs] [ref]";
  assert.equal(plainSearchText(code), code);
  assert.isNull(readableSearchText(code));
  assert.equal(plainSearchText(code + " [docs](./guide.md)"), code + " docs");
});
