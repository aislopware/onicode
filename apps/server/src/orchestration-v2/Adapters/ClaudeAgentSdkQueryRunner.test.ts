// oxlint-disable effecttsgo/node-builtin-import -- the fake CLI and its leftover child are real processes.
import type * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@onicode/shared/HostProcess";
import { AgentScope } from "@onicode/shared/AgentScope";
import { ProviderEventLoggers } from "@onicode/provider-core/server/ProviderEventLoggers";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import { makeProcessDescendantPoll } from "@onicode/provider-core/server/processDescendants";
import { signalProcessGroup } from "@onicode/provider-core/server/processGroup";
import * as PortScanner from "../../preview/PortScanner.ts";
import {
  ClaudeAgentSdkQueryRunner,
  type ClaudeAgentSdkBindings,
  type ClaudeAgentSdkQueryOpenInput,
  layerQueryRunner,
  makeLayerQueryRunner,
  selectMarkedMacOsDescendants,
  spawnClaudeProcessGroup,
} from "./ClaudeAdapter.ts";

const FORK_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const LATE_FORK_SESSION_ID = "22222222-2222-4222-8222-222222222222";

const sessionEntry = (uuid: string, parentUuid: string | null, message: unknown) => ({
  type: parentUuid === null ? "user" : "assistant",
  uuid,
  parentUuid,
  sessionId: FORK_SESSION_ID,
  cwd: "/repo",
  isSidechain: false,
  timestamp: "2026-10-01T00:00:00.000Z",
  message,
});

const writeClaudeSession = Effect.fnUntraced(function* (
  configDir: string,
  entries: ReadonlyArray<unknown> = [
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, { role: "user", content: "hello" }),
    sessionEntry("aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000001", {
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    }),
  ],
  projectFolder = "-repo",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projectDir = path.join(configDir, "projects", projectFolder);
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${FORK_SESSION_ID}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n"),
  );
  return projectDir;
});

const forkRunnerLayer = layerQueryRunner.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
);

const makeTestQueryRunner = (sdk: ClaudeAgentSdkBindings = {}) =>
  makeLayerQueryRunner(sdk).pipe(
    Layer.provide(PortScanner.layerTest),
    Layer.provide(Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined })),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("forks a session stored under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-claude-fork-config-",
      });
      const projectDir = yield* writeClaudeSession(configDir);
      const hostConfigDir = (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
      let inProcessForkCalls = 0;

      const runnerLayer = makeLayerQueryRunner({
        forkSession: (...args) => {
          inProcessForkCalls += 1;
          return Promise.reject(
            new Error(`Unexpected in-process forkSession call: ${JSON.stringify(args)}`),
          );
        },
      }).pipe(
        Layer.provide(PortScanner.layerTest),
        Layer.provide(
          Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
        ),
      );
      const forked = yield* Effect.gen(function* () {
        const runner = yield* ClaudeAgentSdkQueryRunner;
        return yield* runner.forkSession({
          sessionId: FORK_SESSION_ID,
          options: { dir: "/repo" },
          environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
          threadId: ThreadId.make("thread-fork-config-dir"),
          providerSessionId: ProviderSessionId.make("session-fork-config-dir"),
        });
      }).pipe(Effect.provide(runnerLayer));

      assert.notEqual(forked.sessionId, FORK_SESSION_ID);
      const transcript = yield* fileSystem.readFileString(
        path.join(projectDir, `${forked.sessionId}.jsonl`),
      );
      assert.include(transcript, '"content":"hello"');
      assert.include(transcript, '"text":"hi"');
      const inheritedHead = transcript
        .trim()
        .split("\n")
        .findLast((line) => line.includes('"type":"assistant"'))
        ?.match(/"uuid"\s*:\s*"([^"]+)"/)?.[1];
      assert.isString(inheritedHead);
      assert.equal(forked.headMessageId, inheritedHead);
      assert.equal((yield* HostProcess.Environment).CLAUDE_CONFIG_DIR, hostConfigDir);
      assert.equal(inProcessForkCalls, 0);
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
it.effect.each([
  {
    stalled: "forkSession",
    answers: "never",
    expected: { failedWith: "ClaudeSessionForkTimeoutError" },
  },
  {
    stalled: "forkSession",
    answers: "after the deadline",
    expected: { failedWith: "ClaudeSessionForkTimeoutError" },
  },
  { stalled: "forkSession", answers: "after its caller is interrupted", expected: "interrupted" },
  {
    stalled: "getSessionMessages",
    answers: "never",
    expected: { sessionId: LATE_FORK_SESSION_ID },
  },
  {
    stalled: "getSessionMessages",
    answers: "after its caller is interrupted",
    expected: "interrupted",
  },
] as const)(
  "settles a host-config fork whose $stalled answers $answers",
  ({ stalled, answers, expected }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const stalledCall = Promise.withResolvers<void>();
        const never = () => {
          stalledCall.resolve();
          return new Promise<never>(() => {});
        };
        const lateFork = Promise.withResolvers<ClaudeSdk.ForkSessionResult>();
        const deleted = Promise.withResolvers<void>();
        const deleteCalls: Array<Parameters<typeof ClaudeSdk.deleteSession>> = [];
        const runnerLayer = makeLayerQueryRunner({
          forkSession:
            stalled === "getSessionMessages"
              ? async () => ({ sessionId: LATE_FORK_SESSION_ID })
              : answers === "never"
                ? never
                : () => {
                    stalledCall.resolve();
                    return lateFork.promise;
                  },
          getSessionMessages: never,
          deleteSession: async (...args) => {
            deleteCalls.push(args);
            deleted.resolve();
          },
        }).pipe(
          Layer.provide(PortScanner.layerTest),
          Layer.provide(
            Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
          ),
        );
        yield* Effect.gen(function* () {
          const runner = yield* ClaudeAgentSdkQueryRunner;
          const forking = yield* runner
            .forkSession({
              sessionId: FORK_SESSION_ID,
              options: { dir: "/repo" },
              environment: yield* HostProcess.Environment,
              threadId: ThreadId.make("thread-fork-stalled"),
              providerSessionId: ProviderSessionId.make("session-fork-stalled"),
            })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => stalledCall.promise);
          if (expected === "interrupted") yield* Fiber.interrupt(forking);
          else {
            yield* TestClock.adjust("30 seconds");
            const settled = yield* Fiber.join(forking).pipe(
              Effect.catch((error) =>
                Effect.succeed({
                  failedWith: Predicate.hasProperty(error.cause, "_tag")
                    ? error.cause._tag
                    : undefined,
                }),
              ),
            );
            assert.deepEqual(settled, expected);
          }
          // The copy the caller gave up on would otherwise stay among the user's sessions.
          const late = answers !== "never";
          if (late) {
            lateFork.resolve({ sessionId: LATE_FORK_SESSION_ID });
            yield* Effect.promise(() => deleted.promise);
          }
          assert.deepEqual(deleteCalls, late ? [[LATE_FORK_SESSION_ID, { dir: "/repo" }]] : []);
        }).pipe(Effect.provide(runnerLayer));
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  { worker: "never exits" },
  { worker: "exits after the deadline" },
  { worker: "exits after its caller is interrupted" },
] as const)("settles a fork whose history worker for a custom config home $worker", ({ worker }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const workerStarted = yield* Deferred.make<void>();
      const releaseWorker = yield* Deferred.make<void>();
      const deleteSpawned = yield* Deferred.make<void>();
      const workerArgs: Array<ReadonlyArray<string>> = [];
      const stubWorker = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) => {
            workerArgs.push(command._tag === "StandardCommand" ? command.args.map(String) : []);
            if (workerArgs.length > 1) {
              return Deferred.succeed(deleteSpawned, undefined).pipe(
                Effect.andThen(spawner.spawn(ChildProcess.make("true", []))),
              );
            }
            return Deferred.succeed(workerStarted, undefined).pipe(
              Effect.andThen(
                worker === "never exits"
                  ? spawner.spawn(ChildProcess.make("sleep", ["600"]))
                  : Deferred.await(releaseWorker).pipe(
                      Effect.andThen(
                        spawner.spawn(
                          ChildProcess.make("printf", [
                            JSON.stringify({ sessionId: LATE_FORK_SESSION_ID }),
                          ]),
                        ),
                      ),
                    ),
              ),
            );
          });
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const runner = yield* ClaudeAgentSdkQueryRunner;
        const forking = yield* runner
          .forkSession({
            sessionId: FORK_SESSION_ID,
            options: { dir: "/repo" },
            environment: { ...process.env, CLAUDE_CONFIG_DIR: "/nonexistent-claude-home" },
            threadId: ThreadId.make("thread-fork-worker-stalled"),
            providerSessionId: ProviderSessionId.make("session-fork-worker-stalled"),
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(workerStarted);
        if (worker === "exits after its caller is interrupted") yield* Fiber.interrupt(forking);
        else {
          yield* TestClock.adjust("30 seconds");
          const error = yield* Fiber.join(forking).pipe(Effect.flip);
          assert.equal(
            Predicate.hasProperty(error.cause, "_tag") ? error.cause._tag : undefined,
            "ClaudeSessionForkTimeoutError",
          );
          if (worker === "never exits") return;
        }
        // The fork worker finishes the copy, then a second worker deletes it.
        yield* Deferred.succeed(releaseWorker, undefined);
        yield* Deferred.await(deleteSpawned);
        assert.deepEqual(workerArgs[1]?.slice(-3), [
          "deleteSession",
          LATE_FORK_SESSION_ID,
          JSON.stringify({ dir: "/repo" }),
        ]);
      }).pipe(Effect.provide(forkRunnerLayer.pipe(Layer.provide(stubWorker))));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("finds a subagent's launch call under the instance's own CLAUDE_CONFIG_DIR", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-claude-subagent-config-",
      });
      const subagentsDir = path.join(
        yield* writeClaudeSession(configDir),
        FORK_SESSION_ID,
        "subagents",
      );
      yield* fileSystem.makeDirectory(subagentsDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(subagentsDir, "agent-a1.jsonl"),
        JSON.stringify({
          ...sessionEntry("bbbbbbbb-0000-4000-8000-000000000001", null, {
            role: "user",
            content: "launch brief",
          }),
          isSidechain: true,
          agentId: "a1",
        }),
      );
      // Current CLIs record the launch call only in this sidecar, not in the transcript.
      yield* fileSystem.writeFileString(
        path.join(subagentsDir, "agent-a1.meta.json"),
        JSON.stringify({ agentType: "general-purpose", toolUseId: "toolu_launch" }),
      );

      const toolUseId = yield* Effect.gen(function* () {
        const runner = yield* ClaudeAgentSdkQueryRunner;
        return yield* runner.subagentLaunchToolUseId({
          sessionId: FORK_SESSION_ID,
          agentId: "a1",
          dir: "/repo",
          environment: { ...process.env, CLAUDE_CONFIG_DIR: configDir },
          threadId: ThreadId.make("thread-subagent-config-dir"),
          providerSessionId: ProviderSessionId.make("session-subagent-config-dir"),
        });
      }).pipe(Effect.provide(makeTestQueryRunner()));

      assert.equal(toolUseId, "toolu_launch");
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const realQueryRunner = makeTestQueryRunner();

const resumedMcpQueryInput = {
  threadId: ThreadId.make("thread-restart-registration"),
  providerSessionId: ProviderSessionId.make("session-restart-registration"),
  options: {
    resume: FORK_SESSION_ID,
    model: "claude-sonnet-4-6",
    tools: [],
    permissionMode: "default",
    mcpServers: {
      onicode: {
        type: "http",
        url: "http://localhost:3773/mcp",
        headers: { Authorization: "Bearer test-mcp-credential" },
      },
    },
  },
} satisfies ClaudeAgentSdkQueryOpenInput;

it.effect("resumes a session whose history exceeds the status-probe output limit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "oni-claude-large-history-",
    });
    yield* writeClaudeSession(configDir, [
      sessionEntry("aaaaaaaa-0000-4000-8000-000000000001", null, {
        role: "user",
        content: "x".repeat(9 * 1024 * 1024),
      }),
    ]);
    const queryCalls: Array<Parameters<typeof ClaudeSdk.query>[0]> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: (input) => {
            queryCalls.push(input);
            return { close: () => {} } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      resume: true,
      options: { ...options, cwd: "/repo", env: { ...process.env, CLAUDE_CONFIG_DIR: configDir } },
    });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    assert.equal(queryCalls.length, 1);
    assert.equal(queryCalls[0]?.options?.resume, FORK_SESSION_ID);
  }).pipe(Effect.provide(NodeServices.layer)),
);

// The CLI's own re-run plus the empty resume message ran two turns for most tails (CLI 2.1.330).
it.effect.each([
  { case: "an answered request", failed: false },
  { case: "a tool result with no reply", failed: false, toolResult: true },
  { case: "a failed request the user then stopped", failed: true },
  {
    case: "a failed request under a config dir relative to the turn's cwd",
    failed: true,
    relativeConfigDir: true,
  },
])("resumes after $case without the CLI re-running the turn", ({ failed, ...row }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-claude-rerun-" });
    const relativeConfigDir = "relativeConfigDir" in row;
    const configDir = relativeConfigDir ? path.join(root, "config") : root;
    const cwd = relativeConfigDir ? yield* fileSystem.realPath(root) : "/repo";
    const promptUuid = "aaaaaaaa-0000-4000-8000-000000000001";
    const replyUuid = "aaaaaaaa-0000-4000-8000-000000000002";
    yield* writeClaudeSession(
      configDir,
      [
        sessionEntry(promptUuid, null, { role: "user", content: "hello" }),
        sessionEntry(replyUuid, promptUuid, {
          role: "assistant",
          content:
            "toolResult" in row
              ? [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }]
              : [{ type: "text", text: failed ? "API Error: Request rejected (429)" : "hi" }],
          ...(failed ? { model: "<synthetic>" } : {}),
        }),
        ...("toolResult" in row
          ? [
              {
                ...sessionEntry("aaaaaaaa-0000-4000-8000-000000000004", replyUuid, {
                  role: "user",
                  content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" }],
                }),
                type: "user",
              },
            ]
          : []),
        ...(failed
          ? [
              {
                ...sessionEntry("aaaaaaaa-0000-4000-8000-000000000003", replyUuid, {
                  role: "user",
                  content: [{ type: "text", text: "[Request interrupted by user]" }],
                }),
                type: "user",
              },
            ]
          : []),
      ],
      cwd.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    const queryCalls: Array<Parameters<typeof ClaudeSdk.query>[0]> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: (input) => {
            queryCalls.push(input);
            return { close: () => {} } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { mcpServers: _mcpServers, ...options } = resumedMcpQueryInput.options;
    const session = yield* runner.open({
      ...resumedMcpQueryInput,
      resume: true,
      options: {
        ...options,
        cwd,
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: relativeConfigDir ? "config" : configDir,
          CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
        },
      },
    });
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
    const sent = queryCalls[0]?.options;
    assert.equal(sent?.env?.CLAUDE_CODE_RESUME_INTERRUPTED_TURN, "0");
    assert.equal(sent?.resumeSessionAt, failed ? replyUuid : undefined);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "reopens a stalled MCP registration with every server before delivering the resumed prompt",
  () =>
    Effect.gen(function* () {
      const input = {
        ...resumedMcpQueryInput,
        options: {
          ...resumedMcpQueryInput.options,
          mcpServers: {
            tracker: { type: "http", url: "http://localhost:3900/mcp/" },
            offline: { type: "http", url: "http://10.255.255.1:3900/mcp/" },
            ...resumedMcpQueryInput.options.mcpServers,
          },
        },
      } satisfies ClaudeAgentSdkQueryOpenInput;
      const registrationStarted = Promise.withResolvers<void>();
      const disposalStarted = Promise.withResolvers<void>();
      const finishDisposal = Promise.withResolvers<void>();
      const prompts: AsyncIterable<ClaudeSdk.SDKUserMessage>[] = [];
      const queryCalls: Array<Parameters<typeof ClaudeSdk.query>[0]> = [];
      let firstCloseCalls = 0;
      let secondCloseCalls = 0;
      const secondRegistrationCalls: Array<Record<string, ClaudeSdk.McpServerConfig>> = [];
      const firstRegistration = () => {
        registrationStarted.resolve();
        return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
      };
      const secondRegistration = async (servers: Record<string, ClaudeSdk.McpServerConfig>) => {
        secondRegistrationCalls.push(servers);
        return {
          added: ["tracker", "offline", "onicode"],
          removed: [],
          errors: { offline: "connection timed out" },
        };
      };
      const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
        Effect.provide(
          makeTestQueryRunner({
            query: (input) => {
              queryCalls.push(input);
              const { prompt } = input;
              assert.notTypeOf(prompt, "string");
              if (typeof prompt === "string") throw new Error("Expected streaming input");
              prompts.push(prompt);
              return {
                initializationResult: async () => ({}),
                setMcpServers: prompts.length === 1 ? firstRegistration : secondRegistration,
                close: () => {
                  if (prompts.length === 1) firstCloseCalls += 1;
                  else secondCloseCalls += 1;
                },
                [Symbol.asyncDispose]: async () => {
                  firstCloseCalls += 1;
                  disposalStarted.resolve();
                  await finishDisposal.promise;
                },
              } as unknown as ClaudeSdk.Query;
            },
          }),
        ),
      );
      const opening = yield* runner.open(input).pipe(Effect.forkChild);
      yield* Effect.promise(() => registrationStarted.promise);
      yield* TestClock.adjust("90 seconds");
      yield* Effect.promise(() => disposalStarted.promise);
      assert.equal(queryCalls.length, 1);
      finishDisposal.resolve();
      const session = yield* Fiber.join(opening);
      yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

      assert.equal(firstCloseCalls, 1);
      assert.equal(secondCloseCalls, 0);
      assert.equal(queryCalls.length, 2);
      for (const call of queryCalls) {
        assert.equal(call.options?.resume, FORK_SESSION_ID);
        assert.isUndefined(call.options?.mcpServers);
      }
      assert.deepEqual(secondRegistrationCalls, [input.options.mcpServers]);
      assert.isUndefined(session.unavailableMcpServers);
      const message = {
        type: "user",
        message: { role: "user", content: "Continue where you left off." },
        parent_tool_use_id: null,
        session_id: FORK_SESSION_ID,
      } satisfies ClaudeSdk.SDKUserMessage;
      yield* session.offer(message);
      assert.isTrue((yield* Effect.promise(() => prompts[0]![Symbol.asyncIterator]().next())).done);
      const delivered = yield* Effect.promise(() => prompts[1]![Symbol.asyncIterator]().next());
      assert.deepEqual(delivered.value, message);
      assert.isFalse(delivered.done);
    }),
);

it.effect("drops the user's MCP servers when registration stalls on the retry too", () =>
  Effect.gen(function* () {
    const input = {
      ...resumedMcpQueryInput,
      options: {
        ...resumedMcpQueryInput.options,
        mcpServers: {
          offline: { type: "http", url: "http://10.255.255.1:3900/mcp/" },
          ...resumedMcpQueryInput.options.mcpServers,
        },
      },
    } satisfies ClaudeAgentSdkQueryOpenInput;
    const stalled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const registrations: Array<Record<string, ClaudeSdk.McpServerConfig>> = [];
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: () => {
            const attempt = registrations.length;
            return {
              initializationResult: async () => ({}),
              setMcpServers: (servers: Record<string, ClaudeSdk.McpServerConfig>) => {
                registrations.push(servers);
                if (attempt === 2) {
                  return Promise.resolve({ added: ["onicode"], removed: [], errors: {} });
                }
                stalled[attempt]!.resolve();
                return new Promise<ClaudeSdk.McpSetServersResult>(() => {});
              },
              close: () => {},
              [Symbol.asyncDispose]: async () => {},
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const opening = yield* runner.open(input).pipe(Effect.forkChild);
    for (const attempt of stalled) {
      yield* Effect.promise(() => attempt.promise);
      yield* TestClock.adjust("90 seconds");
    }
    const session = yield* Fiber.join(opening);
    yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

    assert.deepEqual(registrations, [
      input.options.mcpServers,
      input.options.mcpServers,
      resumedMcpQueryInput.options.mcpServers,
    ]);
    assert.deepEqual(session.unavailableMcpServers, ["offline"]);
  }),
);

it.effect.each([
  ["opens after a slow CLI boot", "120 seconds", true],
  ["times out a CLI that never boots", "5 minutes", false],
] as const)("%s", ([, bootWait, boots]) =>
  Effect.gen(function* () {
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const booted = Promise.withResolvers<void>();
    let queryCallCount = 0;
    const runner = yield* ClaudeAgentSdkQueryRunner.pipe(
      Effect.provide(
        makeTestQueryRunner({
          query: () => {
            queryCallCount += 1;
            const waiting = attempts[queryCallCount - 1]!;
            return {
              initializationResult: () => {
                waiting.resolve();
                return booted.promise;
              },
              // The CLI answers control requests only after it has booted.
              setMcpServers: async () => {
                waiting.resolve();
                await booted.promise;
                return { added: ["onicode"], removed: [], errors: {} };
              },
              close: () => {},
              [Symbol.asyncDispose]: async () => {},
            } as unknown as ClaudeSdk.Query;
          },
        }),
      ),
    );
    const { resume, ...options } = resumedMcpQueryInput.options;
    const opening = yield* runner
      .open({ ...resumedMcpQueryInput, options: { ...options, sessionId: resume } })
      .pipe(Effect.result, Effect.forkChild);
    yield* Effect.promise(() => attempts[0]!.promise);
    yield* TestClock.adjust(bootWait);
    if (boots) booted.resolve();
    else {
      yield* Effect.promise(() => attempts[1]!.promise);
      yield* TestClock.adjust(bootWait);
    }
    const result = yield* Fiber.join(opening);

    assert.equal(result._tag, boots ? "Success" : "Failure");
    assert.equal(queryCallCount, boots ? 1 : 2);
    if (result._tag === "Success") yield* result.success.close;
    else
      assert.equal(
        makeProviderFailure({
          cause: { _tag: "ProviderAdapterTurnStartError", cause: result.failure },
        }).message,
        "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs.",
      );
  }),
);

function fakeClaudeCli(script: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "oni-claude-cli-"));
  const cli = NodePath.join(dir, "claude");
  NodeFS.writeFileSync(cli, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return cli;
}

const openFakeCli = (cli: string) =>
  Effect.gen(function* () {
    const runner = yield* ClaudeAgentSdkQueryRunner;
    return yield* runner.open({
      threadId: ThreadId.make("thread-fake-cli"),
      providerSessionId: ProviderSessionId.make("session-fake-cli"),
      options: {
        sessionId: "native-session-fake-cli",
        model: "claude-sonnet-4-6",
        tools: [],
        permissionMode: "default",
        pathToClaudeCodeExecutable: cli,
      },
    });
  });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Claude CLI process", () => {
  // The leftover child holds a FIFO open; its death produces EOF without polling.
  it.effect("stops what the CLI left running when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          'sleep 600 > "$dir/alive" &',
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const stopped = yield* Deferred.make<string>();
      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          realQueryRunner.pipe(
            Layer.provide(
              Layer.succeed(AgentScope, {
                ...AgentScope.defaultValue(),
                wrap: ({ command, args }) =>
                  Effect.succeed({ command, args, unit: "onicode-claude-test.scope" }),
                stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
      );
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
      assert.strictEqual(yield* Deferred.await(stopped), "onicode-claude-test.scope");
    }),
  );

  // The default AgentScope is what macOS gets: no systemd scope to catch a job outside the CLI's group.
  it.effect("stops a job the CLI started in its own process group when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  // A Bash call's shell leads its own group and exits at once, so its `nohup … &` job is
  // re-parented, in the dead shell's group, before a poll records it.
  // Use `process.execPath` rather than `/bin/sleep`: on macOS SIP strips env from Apple system binaries.
  it.effect("stops a job the CLI detached before a poll saw it when the session closes", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `perl -e 'setpgrp(0, 0); exec @ARGV' sh -c '"$2" -e "setTimeout(() => {}, 600_000)" > "$1/alive" & echo $! > "$1/leftover.pid"' sh "$dir" ${JSON.stringify(process.execPath)}`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();

      const session = yield* openFakeCli(cli).pipe(Effect.provide(realQueryRunner));
      yield* Effect.promise(() => leftoverStarted);
      yield* session.close;
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  const processRow = (pid: number, ppid: number, startedSecond: number) => ({
    pid,
    ppid,
    pgid: pid,
    startTimeSeconds: startedSecond,
  });

  it.effect(
    "stops at exit only what the CLI left running, never a process that took a job's pid",
    () => {
      const orphan = processRow(1300, 1, 1);
      // Unrelated processes take both finished jobs' pids, one in the second its job started.
      const unrelated = [processRow(1100, 1, 2), processRow(1200, 1, 1)];
      const tables = [
        [
          processRow(1000, 10, 0),
          processRow(1001, 1000, 0),
          processRow(1100, 1001, 1),
          processRow(1200, 1001, 1),
          processRow(1300, 1001, 1),
        ],
        [processRow(1000, 10, 0), orphan],
        [processRow(1000, 10, 0), ...unrelated, orphan],
        [...unrelated, orphan],
      ];
      const tracker = makeProcessDescendantPoll(Effect.sync(() => tables.shift() ?? [])).track(
        1000,
      );
      return Effect.gen(function* () {
        yield* tracker.refresh;
        yield* tracker.refresh;
        yield* tracker.refresh;
        assert.deepStrictEqual(
          (yield* tracker.leftoversWithStartedSince).tracked.map((row) => row.pid),
          [1300],
        );
      });
    },
  );

  // The poll and a session close read the table independently. The older table still lists a
  // re-parented job and the child it just started; the newer one lists a job started since.

  it.effect("reads the process table once per poll for every working CLI", () => {
    let reads = 0;
    const descendantPoll = makeProcessDescendantPoll(
      Effect.sync(() => {
        reads++;
        return [
          processRow(1000, 10, 0),
          processRow(1100, 1000, 1),
          processRow(2000, 10, 0),
          processRow(2100, 2000, 1),
        ];
      }),
    );
    const first = descendantPoll.track(1000);
    const second = descendantPoll.track(2000);
    return Effect.gen(function* () {
      first.work();
      second.work();
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 1);
      assert.deepStrictEqual(
        [...first.tracked.values()].map((row) => row.pid),
        [1100],
      );
      assert.deepStrictEqual(
        [...second.tracked.values()].map((row) => row.pid),
        [2100],
      );
      yield* first.leftovers;
      assert.isTrue(descendantPoll.hasLive());
      // A settled turn reads the table once more, then idles out of polls.
      yield* second.settle;
      assert.strictEqual(reads, 3);
      assert.isFalse(descendantPoll.hasLive());
      yield* descendantPoll.poll;
      assert.strictEqual(reads, 3);
    });
  });

  it.effect.each([{ running: "nothing" }, { running: "a background task" }])(
    "reads the CLI's process tree once when its turn ends with $running running",
    ({ running }) =>
      Effect.gen(function* () {
        const background = running === "a background task";
        const cli = fakeClaudeCli(
          [
            'dir=$(dirname "$0")',
            `while read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done`,
            ...(background
              ? [
                  `echo '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bg-1","task_type":"local_bash","description":"Serve"}],"session_id":"native-session-fake-cli"}'`,
                ]
              : []),
            `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
            'echo $! > "$dir/leftover.pid"',
            `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"native-session-fake-cli"}'`,
            'read -r _ < "$dir/exit"',
          ].join("\n"),
        );
        const dir = NodePath.dirname(cli);
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "exit")]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
            } catch {}
            NodeFS.rmSync(dir, { recursive: true, force: true });
          }),
        );
        const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
        const leftoverStopped = new Promise<void>((resolve) =>
          alive.once("close", () => resolve()),
        );
        alive.resume();
        let listings = 0;
        const countingSpawner = Layer.effect(
          ChildProcessSpawner.ChildProcessSpawner,
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
            return ChildProcessSpawner.make((command) => {
              if (
                command._tag === "StandardCommand" &&
                command.command === "ps" &&
                command.args[0] === "-A"
              )
                listings += 1;
              return spawner.spawn(command);
            });
          }),
        ).pipe(Layer.provide(NodeServices.layer));

        const session = yield* openFakeCli(cli).pipe(
          Effect.provide(
            layerQueryRunner.pipe(
              Layer.provide(countingSpawner),
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
              ),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
        const turnEnded = yield* Deferred.make<void>();
        yield* session.messages.pipe(
          Stream.tap((message) =>
            message.type === "result" ? Deferred.succeed(turnEnded, undefined) : Effect.void,
          ),
          Stream.runDrain,
          Effect.ignore,
          Effect.forkScoped,
        );
        yield* session.offer({
          type: "user",
          message: { role: "user", content: "Start a job." },
          parent_tool_use_id: null,
          session_id: "native-session-fake-cli",
        });
        yield* Deferred.await(turnEnded);
        const listingsAtTurnEnd = listings;
        // Idle, nothing reads the tree; background work keeps reading it, at the watch cadence.
        if (!background) yield* TestClock.adjust("1 minute");
        // The CLI exits on its own, so only the turn-end read can have recorded the job.
        yield* Effect.promise(() => NodeFS.promises.writeFile(NodePath.join(dir, "exit"), "\n"));
        yield* Effect.promise(() => leftoverStopped);
        assert.equal(listings, listingsAtTurnEnd + 1);
      }),
  );

  // Background agents and workflows report only through system messages after the turn's result.
  it.effect("stops a job a background task started after the turn ended when the CLI exits", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `while read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done`,
          `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"native-session-fake-cli"}'`,
          'read -r _ < "$dir/background"',
          `echo '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bg-1","task_type":"local_agent","description":"Watch"}],"session_id":"native-session-fake-cli"}'`,
          // Without a roster the frame says nothing about the task above.
          `echo '{"type":"system","subtype":"background_tasks_changed","session_id":"native-session-fake-cli"}'`,
          `perl -e 'setpgrp(0, 0); exec @ARGV' sleep 600 > "$dir/alive" &`,
          'echo $! > "$dir/leftover.pid"',
          'read -r _ < "$dir/exit"',
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      for (const fifo of ["alive", "background", "exit"])
        NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, fifo)]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            process.kill(Number(NodeFS.readFileSync(NodePath.join(dir, "leftover.pid"), "utf8")));
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const leftoverStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const leftoverStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      // Set once the job runs, so only a table that lists it resolves the read below.
      let jobRunning = false;
      const tableReadWithJob = yield* Deferred.make<void>();
      const observingSpawner = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          return ChildProcessSpawner.make((command) =>
            spawner
              .spawn(command)
              .pipe(
                Effect.tap(() =>
                  jobRunning && command._tag === "StandardCommand" && command.command === "ps"
                    ? Effect.addFinalizer(() =>
                        Deferred.succeed(tableReadWithJob, undefined).pipe(Effect.asVoid),
                      )
                    : Effect.void,
                ),
              ),
          );
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      // The poll's ticks run on the test clock, so the clock is moved only while a tick waits on it.
      const clock = yield* Clock.Clock;
      let pollWaiting = false;
      let pollWaits: Deferred.Deferred<void> | undefined;
      const pollClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        // Only background work keeps the poll after the result, at the slower watch cadence.
        sleep: (duration) =>
          Duration.toMillis(duration) === 10_000
            ? Effect.suspend(() => {
                pollWaiting = true;
                if (pollWaits !== undefined) Deferred.doneUnsafe(pollWaits, Effect.void);
                return clock.sleep(duration);
              }).pipe(Effect.ensuring(Effect.sync(() => (pollWaiting = false))))
            : clock.sleep(duration),
      };

      const session = yield* openFakeCli(cli).pipe(
        Effect.provide(
          layerQueryRunner.pipe(
            Layer.provide(observingSpawner),
            Layer.provide(PortScanner.layerTest),
            Layer.provide(
              Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
            ),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
        Effect.provideService(Clock.Clock, pollClock),
      );
      const turnEnded = yield* Deferred.make<void>();
      const backgroundStarted = yield* Deferred.make<void>();
      yield* session.messages.pipe(
        Stream.tap((message) =>
          message.type === "result"
            ? Deferred.succeed(turnEnded, undefined)
            : message.type === "system" && !("tasks" in message)
              ? Deferred.succeed(backgroundStarted, undefined)
              : Effect.void,
        ),
        Stream.runDrain,
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* session.offer({
        type: "user",
        message: { role: "user", content: "Start a background agent." },
        parent_tool_use_id: null,
        session_id: "native-session-fake-cli",
      });
      yield* Deferred.await(turnEnded);
      yield* Effect.promise(() =>
        NodeFS.promises.writeFile(NodePath.join(dir, "background"), "\n"),
      );
      yield* Deferred.await(backgroundStarted);
      yield* Effect.promise(() => leftoverStarted);
      jobRunning = true;
      pollWaits = yield* Deferred.make<void>();
      if (pollWaiting) yield* Deferred.succeed(pollWaits, undefined);
      yield* Deferred.await(pollWaits);
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(tableReadWithJob);
      // The CLI exits on its own, so only a poll after the result can have recorded the job.
      yield* Effect.promise(() => NodeFS.promises.writeFile(NodePath.join(dir, "exit"), "\n"));
      yield* Effect.promise(() => leftoverStopped);
    }),
  );

  it.effect("spares LaunchServices .app bundles but still stops other marked macOS jobs", () =>
    Effect.gen(function* () {
      const marker = "ONICODE_CLAUDE_CLI=cli-test-id";
      const rows = [
        processRow(4728, 1, 10),
        processRow(4729, 4728, 11),
        processRow(5100, 1, 10),
        processRow(6001, 6000, 10),
        processRow(7000, 1, 10),
      ];
      const psEnvOutput = [
        ` 4728 /Applications/My App.app/Contents/MacOS/My App PATH=/usr/bin ${marker}`,
        ` 4729 /Applications/My App.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper ${marker}`,
        ` 5100 /usr/local/bin/node server.js /Applications/My App.app/Contents/MacOS/My App ${marker}`,
        ` 6001 /Applications/My App.app/Contents/MacOS/My App ${marker}`,
        " 7000 /usr/local/bin/node unrelated.js PATH=/usr/bin",
      ].join("\n");
      const select = (comm: string) =>
        selectMarkedMacOsDescendants(rows, psEnvOutput, marker, () => Effect.succeed(comm));

      const selected = yield* select(
        [" 4728 /Applications/My App.app/Contents/MacOS/My App", " 5100 /usr/local/bin/node"].join(
          "\n",
        ),
      );
      assert.deepStrictEqual(
        selected.map((row) => row.pid),
        [5100, 6001],
      );
      // An unknown executable spares the launchd root, never a job under a live parent.
      const unknown = yield* select("");
      assert.deepStrictEqual(
        unknown.map((row) => row.pid),
        [6001],
      );
    }),
  );

  const rootRefusal =
    "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";

  const startupFailureMessage = (stderr: string) =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(`printf '%s\\n' '${stderr}' >&2\nexit 1`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      return Exit.isFailure(exit)
        ? makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message
        : "";
    });

  // Startup stderr can carry paths, tokens, or settings, so only the known
  // refusal reaches the failure the client shows.
  it.effect("keeps other startup stderr out of the turn failure", () =>
    Effect.gen(function* () {
      const surrounded = yield* startupFailureMessage(
        `token=sk-private-123\n${rootRefusal}\nat /home/private/settings.json`,
      );
      assert.include(surrounded, rootRefusal);
      assert.notInclude(surrounded, "sk-private-123");
      assert.notInclude(surrounded, "/home/private");

      const unknown = yield* startupFailureMessage("token=sk-private-123");
      assert.notInclude(unknown, "sk-private-123");
      // The exit status carries no private text and tells the user the CLI itself died.
      assert.include(unknown, "Claude Code process exited with code 1");

      const missingConversation = yield* startupFailureMessage(
        "No conversation found with session ID: sk-private-123",
      );
      assert.include(missingConversation, "could not find this conversation");
      assert.notInclude(missingConversation, "sk-private-123");
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // What Claude Code writes when the session store behind --resume is gone.
  it.effect("names a resumed conversation Claude Code cannot find", () =>
    Effect.gen(function* () {
      const missing = "No conversation found with session ID: native-session-fake-cli";
      const result = JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        num_turns: 0,
        duration_ms: 0,
        duration_api_ms: 0,
        total_cost_usd: 0,
        usage: {},
        modelUsage: {},
        permission_denials: [],
        errors: [missing],
        session_id: "native-session-fake-cli",
        uuid: "00000000-0000-4000-8000-000000000000",
      });
      const cli = fakeClaudeCli(
        `printf '%s\\n' '${result}'\nprintf '%s\\n' '${missing}' >&2\nexit 1`,
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(NodePath.dirname(cli), { recursive: true, force: true })),
      );
      const session = yield* openFakeCli(cli);
      const exit = yield* Stream.runDrain(session.messages).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.include(
          makeProviderFailure({ cause: exit.cause, class: "transport_error" }).message,
          "could not find this conversation",
        );
      }
    }).pipe(Effect.provide(realQueryRunner)),
  );

  // The CLI keeps running its turn after its pipes close, so a server that
  // crashed would leave it working next to the session it resumes. One that ignores
  // TERM needs the KILL, which a `sleep` on a hung PATH entry used to hold off forever.
  it.effect("stops the CLI when the server that started it goes away", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli(
        ["trap '' TERM", 'exec /bin/sleep 600 > "$(dirname "$0")/alive"'].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      const shadowSleep = NodePath.join(dir, "bin", "sleep");
      NodeFS.mkdirSync(NodePath.dirname(shadowSleep));
      NodeFS.writeFileSync(shadowSleep, `#!/bin/sh\n: > '${dir}/shadow-slept'\n`, { mode: 0o755 });
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "alive")]);
      const child = spawnClaudeProcessGroup({
        command: cli,
        args: [],
        cwd: dir,
        env: { ...process.env, PATH: `${NodePath.dirname(shadowSleep)}:/usr/bin:/bin` },
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- This crash fixture closes pipes itself; aborting on test teardown raises an unrelated process error.
        signal: new AbortController().signal,
      }) as NodeChildProcess.ChildProcess;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          try {
            signalProcessGroup(child.pid ?? 0, "SIGKILL");
          } catch {}
          NodeFS.rmSync(dir, { recursive: true, force: true });
        }),
      );
      const alive = NodeFS.createReadStream(NodePath.join(dir, "alive"));
      const turnStarted = new Promise<void>((resolve) => alive.once("open", () => resolve()));
      const turnStopped = new Promise<void>((resolve) => alive.once("close", () => resolve()));
      alive.resume();
      yield* Effect.promise(() => turnStarted);

      // A dying server's descriptors close; the kernel would do this for it.
      for (const pipe of child.stdio) pipe?.destroy();
      yield* Effect.promise(() => turnStopped);
      assert.isFalse(NodeFS.existsSync(NodePath.join(dir, "shadow-slept")));
    }),
  );

  // A native cwd makes libuv wait for chdir, which a hung mount stalls with the whole server.
  it.effect("enters the cwd in the child, so a missing one fails the CLI and not the spawn", () =>
    Effect.gen(function* () {
      const cli = fakeClaudeCli('pwd -P > "$(dirname "$0")/cwd"');
      const dir = NodePath.dirname(cli);
      const workspace = NodePath.join(dir, "work space");
      NodeFS.mkdirSync(workspace);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const exitCode = (cwd: string) =>
        Effect.promise(
          () =>
            new Promise<number | null>((resolve) =>
              spawnClaudeProcessGroup({
                command: cli,
                args: [],
                cwd,
                env: process.env,
                signal: new AbortController().signal,
              }).once("exit", resolve),
            ),
        );
      assert.equal(yield* exitCode(workspace), 0);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(dir, "cwd"), "utf8"),
        `${NodeFS.realpathSync(workspace)}\n`,
      );
      assert.equal(yield* exitCode(NodePath.join(dir, "missing")), 125);
    }),
  );

  // A restarted server reaps recorded CLIs, so a CLI must never run before its record exists.

  // Under memory pressure a healthy launcher can answer one unrelated spawn after the deadline.

  it.effect("marks the CLI's jobs with its thread and counts it as an agent until it exits", () => {
    let runningAgents = 0;
    let releaseAgent!: () => void;
    const agentReleased = new Promise<void>((resolve) => (releaseAgent = resolve));
    const runner = layerQueryRunner.pipe(
      Layer.provide(
        Layer.effect(
          PortScanner.PortDiscovery,
          Effect.gen(function* () {
            const base = yield* PortScanner.PortDiscovery;
            return {
              ...base,
              trackAgent: () => {
                runningAgents += 1;
                return () => {
                  runningAgents -= 1;
                  releaseAgent();
                };
              },
            };
          }),
        ).pipe(Layer.provide(PortScanner.layerTest)),
      ),
      Layer.provide(
        Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Effect.gen(function* () {
      const cli = fakeClaudeCli(
        [
          'dir=$(dirname "$0")',
          `printf '%s %s' "$${PortScanner.AGENT_THREAD_ENV}" "$CLAUDE_CODE_TASK_LIST_ID" > "$dir/thread"`,
          "cat > /dev/null",
        ].join("\n"),
      );
      const dir = NodePath.dirname(cli);
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "thread")]);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
      );
      const threadRead = new Promise<string>((resolve) => {
        let thread = "";
        NodeFS.createReadStream(NodePath.join(dir, "thread"), "utf8")
          .on("data", (chunk) => (thread += chunk))
          .once("end", () => resolve(thread));
      });

      const session = yield* openFakeCli(cli);
      assert.equal(yield* Effect.promise(() => threadRead), "thread-fake-cli thread-fake-cli");
      assert.equal(runningAgents, 1);
      yield* session.close;
      yield* Effect.promise(() => agentReleased);
      assert.equal(runningAgents, 0);
    }).pipe(Effect.provide(runner));
  });

  it.effect.each([
    { label: "bundled SDK (undefined path)", binaryPath: undefined },
    { label: ".js CLI entrypoint", binaryPath: "C:\\tools\\claude\\cli.js" },
  ])(
    "wraps, holds, and stops Windows job scope for $label while serializing hold before stop",
    ({ binaryPath }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const events: Array<string> = [];
          const holdStarted = yield* Deferred.make<void>();
          const releaseHold = yield* Deferred.make<void>();
          const stopped = yield* Deferred.make<void>();
          const fakeUnit = "onicode-claude-test1234.job";
          const fakeScope = {
            ...AgentScope.defaultValue(),
            wrap: ({ command, args }: { command: string; args: ReadonlyArray<string> }) =>
              Effect.sync(() => {
                events.push(`wrap:${command}`);
                return { command, args, unit: fakeUnit };
              }),
            hold: (unit: string, pid: number) =>
              Effect.gen(function* () {
                events.push(`hold:start:${unit}:${pid > 0}`);
                yield* Deferred.succeed(holdStarted, undefined);
                yield* Deferred.await(releaseHold);
                events.push(`hold:end:${unit}`);
              }),
            stop: (unit: string) =>
              Effect.gen(function* () {
                events.push(`stop:${unit}`);
                yield* Deferred.succeed(stopped, undefined);
              }),
          };

          let capturedOptions: ClaudeSdk.Options | undefined;
          yield* Effect.gen(function* () {
            const runner = yield* ClaudeAgentSdkQueryRunner;
            const session = yield* runner.open({
              threadId: ThreadId.make("thread-win32-scope"),
              providerSessionId: ProviderSessionId.make("session-win32-scope"),
              options: {
                ...(binaryPath === undefined ? {} : { pathToClaudeCodeExecutable: binaryPath }),
                sessionId: "session-win32-scope",
                model: "claude-sonnet-4-6",
                tools: [],
                permissionMode: "default",
              },
            });
            yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));

            assert.equal(capturedOptions?.pathToClaudeCodeExecutable, binaryPath);
            assert.isDefined(capturedOptions?.spawnClaudeCodeProcess);
            assert.deepEqual(events, [`wrap:${binaryPath ?? "claude"}`]);

            // Spawn a fast-exiting process so "exit" arrives while hold is still in flight.
            const child = capturedOptions!.spawnClaudeCodeProcess!({
              command: process.execPath,
              args: ["-e", ""],
              cwd: process.cwd(),
              env: process.env,
              // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- test stub AbortSignal for SDK spawn options.
              signal: new AbortController().signal,
            });
            const childExited = new Promise<void>((resolve) => {
              if (child.exitCode !== null || child.signalCode != null) resolve();
              else child.once("exit", () => resolve());
            });

            yield* Deferred.await(holdStarted);
            yield* Effect.promise(() => childExited);
            // Even though the child already exited, stop must wait until hold completes.
            yield* Effect.yieldNow;
            assert.deepEqual(events, [
              `wrap:${binaryPath ?? "claude"}`,
              `hold:start:${fakeUnit}:true`,
            ]);

            yield* Deferred.succeed(releaseHold, undefined);
            yield* Deferred.await(stopped);
            assert.deepEqual(events, [
              `wrap:${binaryPath ?? "claude"}`,
              `hold:start:${fakeUnit}:true`,
              `hold:end:${fakeUnit}`,
              `stop:${fakeUnit}`,
            ]);
          }).pipe(
            Effect.provide(
              makeLayerQueryRunner({
                query: (params) => {
                  capturedOptions = params.options;
                  return { close: () => {} } as unknown as ClaudeSdk.Query;
                },
              }).pipe(
                Layer.provide(Layer.succeed(AgentScope, fakeScope)),
                Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
                Layer.provide(PortScanner.layerTest),
                Layer.provide(
                  Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
                ),
                Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              ),
            ),
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([
    { label: "bundled SDK (undefined path)", binaryPath: undefined },
    { label: ".js CLI entrypoint", binaryPath: "/usr/local/lib/claude/cli.js" },
  ])("still skips agentScope.wrap on Linux for $label", ({ binaryPath }) =>
    Effect.scoped(
      Effect.gen(function* () {
        let wrapCalls = 0;
        const fakeScope = {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }: { command: string; args: ReadonlyArray<string> }) =>
            Effect.sync(() => {
              wrapCalls += 1;
              return { command, args, unit: "onicode-claude-linux123.scope" };
            }),
        };
        yield* Effect.gen(function* () {
          const runner = yield* ClaudeAgentSdkQueryRunner;
          const session = yield* runner.open({
            threadId: ThreadId.make("thread-linux-script-skip"),
            providerSessionId: ProviderSessionId.make("session-linux-script-skip"),
            options: {
              ...(binaryPath === undefined ? {} : { pathToClaudeCodeExecutable: binaryPath }),
              sessionId: "session-linux-script-skip",
              model: "claude-sonnet-4-6",
              tools: [],
              permissionMode: "default",
            },
          });
          yield* Effect.addFinalizer(() => session.close.pipe(Effect.orDie));
          assert.equal(wrapCalls, 0);
        }).pipe(
          Effect.provide(
            makeLayerQueryRunner({
              query: () => ({ close: () => {} }) as unknown as ClaudeSdk.Query,
            }).pipe(
              Layer.provide(Layer.succeed(AgentScope, fakeScope)),
              Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
              Layer.provide(PortScanner.layerTest),
              Layer.provide(
                Layer.succeed(ProviderEventLoggers, { native: undefined, canonical: undefined }),
              ),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        );
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
