import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@onicode/contracts/baseSchemas";
import type { ModelSelection } from "@onicode/contracts/modelSelection";
import type {
  OrchestratorMcpScheduleTaskInput,
  OrchestratorMcpTarget,
} from "@onicode/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@onicode/contracts/providerInstance";
import type { ThreadAccountRouting } from "@onicode/contracts/providerPool";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Pools from "../../testkit/AccountPools.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const auto = { mode: "auto" as const, poolId: Pools.claudePoolId };
const pinned = { mode: "pinned" as const, poolId: Pools.claudePoolId };
const autoAntigravity = { mode: "auto" as const, poolId: Pools.antigravityPoolId };
const claude: ReadonlyArray<string> = ["claudeAu", "claudeTeam"];
const antigravity: ReadonlyArray<string> = ["antigravity-2", "antigravity-3"];
const { claudeTeam } = Pools.accounts;

const environment = descriptorOf("routing-test", "Routing test");
const parentThreadId = ThreadId.make("thread:routing-parent");
const projectId = ProjectId.make("project:routing");
const scopeOf = (providerInstanceId: ProviderInstanceId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("routing-test"),
  requestNamespace: "provider-session:routing",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:routing",
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeLayer = (accounts = Object.values(Pools.accounts)) =>
  Mcp.layer.pipe(
    Layer.provideMerge(Pools.layerRouter),
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "oni-mcp-routing-test-",
        name: "mcp-routing-test",
        environmentDescriptor: environment,
        settings: Pools.settings,
        runEffectWorker: false,
        providerRegistry: ProviderRegistryMock.layer(accounts),
        adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(
          accounts.map(({ instanceId, driver }) => ({
            instanceId,
            driver,
            getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
            planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
            openSession: () => Effect.die("No provider process needed in this test."),
          })),
        ),
      }),
    ),
    Layer.fresh,
  );

/** A running parent thread, whose agent calls the tools. */
const startParent = Effect.fn("test.startParent")(function* (input: {
  readonly accountRouting?: ThreadAccountRouting | undefined;
  readonly modelSelection?: ModelSelection;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectService.ProjectService;
  const modelSelection = input.modelSelection ?? {
    instanceId: claudeTeam.instanceId,
    model: "claude-opus-5-5",
  };
  yield* projects.create({
    commandId: CommandId.make("project:create"),
    projectId,
    title: "Routing",
    workspaceRoot: process.cwd(),
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("parent:create"),
    threadId: parentThreadId,
    projectId,
    title: "Parent",
    modelSelection,
    ...(input.accountRouting === undefined ? {} : { accountRouting: input.accountRouting }),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make("parent:start"),
    threadId: parentThreadId,
    messageId: MessageId.make("parent:message"),
    text: "Delegate.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
  const parent = yield* orchestrator.getThreadProjection(parentThreadId);
  return { orchestrator, scope: scopeOf(parent.thread.modelSelection.instanceId) };
});

interface Case {
  readonly name: string;
  readonly target?: OrchestratorMcpTarget;
  readonly parent?: ThreadAccountRouting;
  readonly parentModel?: ModelSelection;
  readonly on: ReadonlyArray<string>;
  readonly model?: string;
  readonly routing: ThreadAccountRouting | null;
}

const cases: ReadonlyArray<Case> = [
  {
    name: "a named account under an Auto parent is pinned",
    target: { providerInstanceId: claudeTeam.instanceId },
    parent: auto,
    on: ["claudeTeam"],
    routing: pinned,
  },
  {
    name: "a named account with its pool is pinned",
    target: { providerInstanceId: claudeTeam.instanceId, poolId: Pools.claudePoolId },
    parent: auto,
    on: ["claudeTeam"],
    routing: pinned,
  },
  {
    name: "a named account outside every pool takes none of its parent's routing",
    target: {
      providerInstanceId: Pools.accounts.claudeApiKey.instanceId,
      model: "claude-opus-5-5",
    },
    parent: auto,
    on: ["claudeApiKey"],
    routing: null,
  },
  {
    name: "a pool alone routes",
    target: { poolId: Pools.claudePoolId, model: "claude-opus-5-5" },
    parent: pinned,
    on: claude,
    routing: auto,
  },
  {
    name: "a bare target of an Auto parent routes",
    parent: auto,
    on: claude,
    routing: auto,
  },
  {
    name: "a bare target of a pinned parent stays on its account",
    parent: pinned,
    on: ["claudeTeam"],
    routing: pinned,
  },
  {
    name: "a bare target of an unrouted parent is routed by the pool",
    on: claude,
    routing: auto,
  },
  {
    name: "a bare target never follows a stale pool id to another driver",
    parent: autoAntigravity,
    on: claude,
    routing: auto,
  },
  {
    name: "another driver routes in that driver's pool",
    target: { driverKind: Pools.accounts.antigravity2.driver, model: "gemini-4-neon" },
    parent: pinned,
    on: antigravity,
    routing: autoAntigravity,
  },
  {
    name: "a pool takes a model with its thinking level in the name",
    target: { poolId: Pools.antigravityPoolId, model: "gemini-4-neon-high" },
    parent: auto,
    on: antigravity,
    model: "gemini-4-neon",
    routing: autoAntigravity,
  },
];

it.effect.each(cases)("delegate_task: $name", (testCase) =>
  Effect.gen(function* () {
    const { orchestrator, scope } = yield* startParent({ accountRouting: testCase.parent });
    const mcp = yield* Mcp.OrchestratorMcpService;
    const task = yield* mcp.delegateTask(scope, {
      task: "Review",
      mode: "async",
      ...(testCase.target === undefined ? {} : { target: testCase.target }),
    });
    const { thread } = yield* orchestrator.getThreadProjection(task.childThreadId!);
    expect(testCase.on).toContain(thread.modelSelection.instanceId);
    if (testCase.model !== undefined) expect(thread.modelSelection.model).toBe(testCase.model);
    expect(thread.accountRouting ?? null).toEqual(testCase.routing);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("create_threads stores the same routing as delegate_task", () =>
  Effect.gen(function* () {
    const { orchestrator, scope } = yield* startParent({ accountRouting: autoAntigravity });
    const mcp = yield* Mcp.OrchestratorMcpService;
    const { threads } = yield* mcp.createThreads(scope, {
      threads: [
        { prompt: "Named", target: { providerInstanceId: claudeTeam.instanceId } },
        { prompt: "Bare" },
      ],
    });
    const routing = yield* Effect.forEach(threads, ({ threadId }) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ thread }) => thread.accountRouting)),
    );
    expect(routing).toEqual([pinned, auto]);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "a pool whose accounts do not list the model says so, instead of claiming an outage",
  () =>
    Effect.gen(function* () {
      const { scope } = yield* startParent({ accountRouting: auto });
      const mcp = yield* Mcp.OrchestratorMcpService;
      const refused = yield* mcp
        .delegateTask(scope, {
          task: "Review",
          mode: "async",
          target: { poolId: Pools.antigravityPoolId, model: "gemini-9" },
        })
        .pipe(Effect.flip);
      expect(refused.code).toBe("model_unavailable");
      expect(refused.message).toContain("gemini-4-neon");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { name: "null keeps the task on its account", input: { accountRouting: null }, routing: pinned },
  { name: "omitted follows the parent, in the right pool", input: {}, routing: auto },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly input: Partial<OrchestratorMcpScheduleTaskInput>;
  readonly routing: ThreadAccountRouting;
}>)("schedule_task: $name", ({ input, routing }) =>
  Effect.gen(function* () {
    const { scope } = yield* startParent({ accountRouting: autoAntigravity });
    const mcp = yield* Mcp.OrchestratorMcpService;
    const schedules = yield* ScheduledTaskService.ScheduledTaskService;
    const { scheduledTaskId } = yield* mcp.scheduleTask(scope, {
      prompt: "Check",
      schedule: { type: "interval", everyMs: 60_000 },
      bindToCurrentThread: false,
      ...input,
    });
    const stored = (yield* schedules.list()).tasks.find((task) => task.id === scheduledTaskId);
    expect(stored?.accountRouting).toEqual(routing);

    if (input.accountRouting === undefined) {
      yield* mcp.updateScheduledTask(scope, { scheduledTaskId, accountRouting: null });
      const updated = (yield* schedules.list()).tasks.find((task) => task.id === scheduledTaskId);
      expect(updated?.accountRouting).toEqual(pinned);
    }
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("capabilities keep an account open when only one of its model families is blocked", () =>
  Effect.gen(function* () {
    const mark = (scope: string) => ({
      scope,
      state: "closed" as const,
      kind: "quota_hard" as const,
      strikes: 1,
      epoch: 0,
    });
    const capabilities = Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) => mcp.capabilities(scopeOf(claudeTeam.instanceId))),
    );
    const poolWith = (scopes: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* startParent({ accountRouting: auto });
        const pool = (yield* capabilities).pools?.find(
          (candidate) => candidate.poolId === Pools.claudePoolId,
        );
        return {
          healthyCount: pool?.healthyCount,
          team: pool?.members.find((member) => member.providerInstanceId === claudeTeam.instanceId),
        };
      }).pipe(
        Effect.provide(
          makeLayer(
            Object.values(Pools.accounts).map((account) =>
              account === claudeTeam ? { ...account, poolHealth: scopes.map(mark) } : account,
            ),
          ),
        ),
      );

    const oneFamily = yield* poolWith(["claude:opus"]);
    expect(oneFamily.team).toMatchObject({ healthState: "open", closedScopes: ["claude:opus"] });
    expect(oneFamily.healthyCount).toBe(3);

    const wholeAccount = yield* poolWith(["*"]);
    expect(wholeAccount.team?.healthState).toBe("closed");
    expect(wholeAccount.team?.closedScopes).toBeUndefined();
    expect(wholeAccount.healthyCount).toBe(2);
  }),
);
