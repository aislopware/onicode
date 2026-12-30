import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@onicode/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Pools from "../../testkit/AccountPools.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowAgentThreads from "./WorkflowAgentThreads.ts";
import { unavailable, WorkflowForge } from "./WorkflowForge.ts";

const projectId = ProjectId.make("project:workflow-routing");
const opusOn = (account: { readonly instanceId: string }) => ({
  instanceId: account.instanceId,
  model: "claude-opus-5-5",
});

it.effect("a step that names an account is pinned to it", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const layerLaunches = Layer.effect(
      ThreadLaunch.ThreadLaunchService,
      Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
        ThreadLaunch.ThreadLaunchService.of({
          ...real,
          launch: (input) => {
            launched.push(input);
            return Effect.fail(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: input.commandId,
                projectId: input.projectId,
                cause: new Error("Only the launch input matters here."),
              }),
            );
          },
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* (yield* ProjectService.ProjectService).create({
        commandId: CommandId.make("project:create"),
        projectId,
        title: "Workflow routing",
        workspaceRoot: process.cwd(),
      });
      const agents = yield* WorkflowAgents;
      for (const account of [Pools.accounts.claudeTeam, Pools.accounts.claudeApiKey]) {
        yield* agents
          .start({
            key: `run/${account.instanceId}`,
            origin: { runId: "run", workflow: "triage", step: "fix" },
            title: "triage: fix",
            prompt: "Fix it.",
            outputSchema: undefined,
            model: opusOn(account),
            project: projectId,
            environment: undefined,
            thread: undefined,
          })
          .pipe(Effect.flip);
      }
    }).pipe(
      Effect.provide(
        WorkflowAgentThreads.layer.pipe(
          Layer.provide(layerLaunches),
          Layer.provide(ThreadIssueService.layer),
          Layer.provide(Layer.succeed(WorkflowForge, unavailable)),
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "oni-workflow-routing-",
              name: "workflow-routing",
              settings: Pools.settings,
              providerRegistry: ProviderRegistryMock.layer(Object.values(Pools.accounts)),
            }),
          ),
        ),
      ),
    );
    expect(
      launched.map((input) => [input.modelSelection.instanceId, input.accountRouting]),
    ).toEqual([
      ["claudeTeam", { mode: "pinned", poolId: Pools.claudePoolId }],
      ["claudeApiKey", undefined],
    ]);
  }),
);
