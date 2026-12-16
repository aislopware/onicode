// oxlint-disable effecttsgo/node-builtin-import -- Junction fixtures work without symlink privileges on Windows.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as NetService from "@onicode/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  launchModelSelection,
  messageRole,
  readLatestMessages,
  resolveProject,
  threadCommand,
  ThreadToolSessionConnector,
  type ThreadTools,
  waitForRun,
} from "./thread.ts";

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const acquireOwnedServer = Effect.fn("thread.test.acquireOwnedServer")(function* (
  statePath: string,
) {
  const path = yield* Path.Path;
  // A live server creates and migrates its SQLite database before holding the ownership lock.
  yield* Effect.void.pipe(
    Effect.provide(
      SqlitePersistence.layerFromPath(path.join(path.dirname(statePath), "statev2.sqlite")),
    ),
  );
  yield* ServerOwnership.acquireServerOwnership(statePath).pipe(
    Effect.provide(ProcessRunner.layer),
  );
});

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

it.effect("list includes delegated threads and leaves out subagents", () =>
  Effect.gen(function* () {
    const calls = [
      { includeSubagents: false, includeDelegated: true, cursor: 0 },
      { includeSubagents: false, includeDelegated: true, cursor: 2 },
    ] as const;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-list-" });
    const statePath = path.join(baseDir, "userdata", "server-runtime.json");
    yield* acquireOwnedServer(statePath);
    yield* persistServerRuntimeState({
      path: statePath,
      state: {
        ...(yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        })),
        ownerId: "test-owner",
      },
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = {
      ...item("child"),
      parentThreadId: "root",
      relationshipToParent: "subagent",
    };
    const delegatedLater = { ...delegated, threadId: "delegated-later" };
    const listCalls: Array<Record<string, unknown>> = [];
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "oni_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "oni_thread_list") {
          listCalls.push(args);
          const all = args.includeSubagents
            ? [root, subagent, delegated, delegatedLater]
            : args.includeDelegated
              ? [root, delegated, delegatedLater]
              : [root];
          const cursor = Number(args.cursor);
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: all.slice(cursor, cursor + 2),
              nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
              total: all.length,
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated", "delegated-later"],
    );
    // On a current server, pages hold only rows the CLI shows: subagents never cost a page.
    assert.deepStrictEqual(
      listCalls.map(({ includeSubagents, includeDelegated, cursor }) => ({
        includeSubagents,
        includeDelegated,
        cursor,
      })),
      [...calls],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-list-prs-" });
    const statePath = path.join(baseDir, "userdata", "server-runtime.json");
    yield* acquireOwnedServer(statePath);
    yield* persistServerRuntimeState({
      path: statePath,
      state: {
        ...(yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        })),
        ownerId: "test-owner",
      },
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "oni_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "oni_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [thread],
              nextCursor: null,
              total: 1,
            },
          });
        if (tool === "list_thread_pull_requests")
          return Effect.succeed({
            structuredContent: {
              pullRequests: numbers.map(entry),
              chains: [],
              nextCursor: null,
              total: numbers.length,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number }>;
    }>;
    assert.deepStrictEqual(
      (listed[0]?.pullRequests ?? []).map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-list-" });
    const statePath = path.join(baseDir, "userdata", "server-runtime.json");
    yield* acquireOwnedServer(statePath);
    yield* persistServerRuntimeState({
      path: statePath,
      state: {
        ...(yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        })),
        ownerId: "test-owner",
      },
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool) => {
        if (tool === "oni_project_list")
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        if (tool === "oni_thread_list")
          return Effect.succeed({
            structuredContent: {
              projectId,
              currentThreadId: null,
              threads: [asking],
              nextCursor: null,
              total: 1,
            },
          });
        return Effect.die(`unexpected ${tool} call`);
      }),
    );
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-send-" });
    const statePath = path.join(baseDir, "userdata", "server-runtime.json");
    yield* acquireOwnedServer(statePath);
    yield* persistServerRuntimeState({
      path: statePath,
      state: {
        ...(yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        })),
        ownerId: "test-owner",
      },
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    const withSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool !== "oni_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds: ["request-1"] }
            : action === "read"
              ? { requestId: "request-1", questions }
              : { sequence: 7 },
      });
    });
    const send = (message: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
      ]).pipe(withSession);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in Onicode.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in Onicode.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2 }],
        message: "blue",
        detail: unanswered,
      },
      {
        pending: [{ ...fixed, multiSelect: true, minSelections: 2, allowCustomAnswer: true }],
        message: "blue",
        detail: unanswered,
      },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }

    // A single request with multiple questions cannot be answered with one shared message.
    calls.length = 0;
    const withMultiSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool !== "oni_pending_request") return Effect.die(`unexpected ${tool} call`);
      const action = (args as { readonly action: string }).action;
      return Effect.succeed({
        structuredContent:
          action === "list"
            ? { requestIds: ["request-2"] }
            : action === "read"
              ? {
                  requestId: "request-2",
                  questions: [
                    { id: "color", options: [] },
                    { id: "destination", options: [] },
                  ],
                }
              : Effect.die("must not respond to multi-question request"),
      });
    });
    const multiError = yield* Effect.flip(
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        "blue",
        "--base-dir",
        baseDir,
      ]).pipe(withMultiSession),
    );
    assert.strictEqual(multiError._tag, "ThreadUsageError");
    assert.include(multiError.message, "waiting on 2 questions");
    assert.isFalse(
      calls.some(
        (entry) =>
          entry.tool === "oni_pending_request" &&
          (entry.args as { readonly action?: string }).action === "respond",
      ),
    );

    // --output-schema only applies to a new turn, so it must fail before answering a question.
    const schemaPath = path.join(baseDir, "schema.json");
    yield* fs.writeFileString(
      schemaPath,
      JSON.stringify({ type: "object", properties: { ok: { type: "boolean" } } }),
    );
    calls.length = 0;
    const schemaError = yield* Effect.flip(
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        "blue",
        "--output-schema",
        schemaPath,
        "--base-dir",
        baseDir,
      ]).pipe(withSession),
    );
    assert.strictEqual(schemaError._tag, "ThreadUsageError");
    assert.include(schemaError.message, "--output-schema");
    assert.deepStrictEqual(calls, [
      { tool: "oni_pending_request", args: { action: "list", threadId } },
    ]);

    // send --wait prefers the answering runId returned by respond even if a queued run starts first.
    const makeReadResult = (
      activeRunId: string | null,
      latestRunId: string | null,
      reply?: { readonly runId: string; readonly text: string },
    ) => ({
      thread: {
        threadId,
        projectId: ProjectId.make("project-1"),
        title: "Waiting thread",
        createdBy: "user",
        creationSource: "web",
        status: activeRunId === null ? "completed" : "running",
        latestRunId,
        activeRunId,
        providerInstanceId: "codex",
        model: "gpt-6.1-sol",
        runtimeMode: "full-access",
        interactionMode: "default",
        linkedPullRequest: null,
        titleRegeneration: null,
        branch: null,
        worktreePath: null,
        parentThreadId: null,
        relationshipToParent: null,
        runCount: 1,
        itemCount: reply === undefined ? 0 : 1,
        pendingRequestCount: 0,
        archived: false,
        settled: false,
        settledAt: null,
        snoozed: false,
        snoozedUntil: null,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
      recentRuns: [],
      items:
        reply === undefined
          ? []
          : [
              {
                position: 1,
                visibility: "local",
                sourceThreadId: threadId,
                itemId: "item-reply",
                runId: reply.runId,
                messageId: null,
                createdBy: "agent",
                creationSource: "provider",
                type: "assistant_message",
                status: "completed",
                title: null,
                text: reply.text,
                textTruncated: false,
                updatedAt: "2026-12-10T00:00:01.000Z",
              },
            ],
      nextPosition: null,
      hasMore: false,
    });
    calls.length = 0;
    const withWaitRunIdSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "oni_pending_request") {
        const action = (args as { readonly action: string }).action;
        return Effect.succeed({
          structuredContent:
            action === "list"
              ? { requestIds: ["request-3"] }
              : action === "read"
                ? { requestId: "request-3", questions: [{ id: "color", options: [] }] }
                : { sequence: 9, runId: "run-answered" },
        });
      }
      if (tool === "oni_thread_read") {
        const readArgs = args as { readonly limit?: number };
        if (readArgs.limit === 1) {
          // Simulates a queued run already active when post-respond reads run.
          return Effect.succeed({
            structuredContent: makeReadResult("run-queued", "run-queued"),
          });
        }
        return Effect.succeed({
          structuredContent: makeReadResult("run-queued", "run-queued", {
            runId: "run-answered",
            text: "Answered reply",
          }),
        });
      }
      if (tool === "oni_thread_wait") {
        const waitArgs = args as { readonly runId?: string };
        return Effect.succeed({
          structuredContent: {
            threadId,
            runId: waitArgs.runId ?? null,
            status: waitArgs.runId === undefined ? "waiting" : "completed",
            timedOut: waitArgs.runId === undefined,
          },
        });
      }
      return Effect.die(`unexpected ${tool} call`);
    });
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "blue",
      "--wait",
      "--base-dir",
      baseDir,
    ]).pipe(withWaitRunIdSession);
    assert.deepStrictEqual(
      calls.find(
        (entry) =>
          entry.tool === "oni_thread_wait" &&
          (entry.args as { readonly runId?: string }).runId !== undefined,
      ),
      {
        tool: "oni_thread_wait",
        args: { threadId, runId: "run-answered", timeoutMs: 15_000 },
      },
    );
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered reply");

    // Older servers omit runId from respond; send --wait falls back to activeRunId ?? latestRunId.
    calls.length = 0;
    const withWaitFallbackSession = provideToolSession((tool, args) => {
      calls.push({ tool, args });
      if (tool === "oni_pending_request") {
        const action = (args as { readonly action: string }).action;
        return Effect.succeed({
          structuredContent:
            action === "list"
              ? { requestIds: ["request-4"] }
              : action === "read"
                ? { requestId: "request-4", questions: [{ id: "color", options: [] }] }
                : { sequence: 10 },
        });
      }
      if (tool === "oni_thread_read") {
        const readArgs = args as { readonly limit?: number };
        if (readArgs.limit === 1) {
          return Effect.succeed({
            structuredContent: makeReadResult("run-fallback", "run-fallback"),
          });
        }
        return Effect.succeed({
          structuredContent: makeReadResult("run-fallback", "run-fallback", {
            runId: "run-fallback",
            text: "Fallback reply",
          }),
        });
      }
      if (tool === "oni_thread_wait") {
        const waitArgs = args as { readonly runId?: string };
        return Effect.succeed({
          structuredContent: {
            threadId,
            runId: waitArgs.runId ?? null,
            status: waitArgs.runId === undefined ? "waiting" : "completed",
            timedOut: waitArgs.runId === undefined,
          },
        });
      }
      return Effect.die(`unexpected ${tool} call`);
    });
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "send",
      threadId,
      "blue",
      "--wait",
      "--base-dir",
      baseDir,
    ]).pipe(withWaitFallbackSession);
    assert.deepStrictEqual(
      calls.find(
        (entry) =>
          entry.tool === "oni_thread_wait" &&
          (entry.args as { readonly runId?: string }).runId !== undefined,
      ),
      {
        tool: "oni_thread_wait",
        args: { threadId, runId: "run-fallback", timeoutMs: 15_000 },
      },
    );
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Fallback reply");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect(
  "start resolves project ids and registered aliases through absolute, relative, and home-relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "oni-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const aliasRoot = path.join(home, "My Project Alias");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const linkedModels = path.join(workspaceRoot, "src", "models");
      const outsideDir = path.join(root, "outside");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(linkedModels, { recursive: true });
      yield* fs.makeDirectory(outsideDir);
      yield* fs.makeDirectory(cwd);
      yield* Effect.promise(() => NodeFSP.symlink(workspaceRoot, aliasRoot, "junction"));
      const appRoot = path.join(nestedRoot, "app");
      yield* fs.makeDirectory(appRoot);
      yield* Effect.promise(() =>
        NodeFSP.symlink(appRoot, path.join(home, "app-link"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(linkedModels, path.join(cwd, "models"), "junction"),
      );
      yield* Effect.promise(() =>
        NodeFSP.symlink(outsideDir, path.join(cwd, "outside"), "junction"),
      );
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: ProjectId.make("home-project"), title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("alias-project"), title: "Alias", workspaceRoot: aliasRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        {
          id: ProjectId.make("absent-project"),
          title: "Absent",
          workspaceRoot: path.join(aliasRoot, "absent"),
        },
        {
          id: ProjectId.make("physical-absent-project"),
          title: "Physical absent",
          workspaceRoot: path.join(workspaceRoot, "absent"),
        },
        {
          id: ProjectId.make("outside-absent-project"),
          title: "Outside absent",
          workspaceRoot: path.join(cwd, "outside", "absent"),
        },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      const statePath = path.join(baseDir, "userdata", "server-runtime.json");
      yield* acquireOwnedServer(statePath);
      yield* persistServerRuntimeState({
        path: statePath,
        state: {
          ...(yield* makePersistedServerRuntimeState({
            config: { host: "127.0.0.1", dev: false },
            port: 3_773,
          })),
          ownerId: "test-owner",
        },
      });
      const withSession = provideToolSession((tool, args) => {
        switch (tool) {
          case "oni_project_list":
            return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
          case "oni_thread_launch":
            return Effect.succeed({
              structuredContent: { threadId, projectId: args.projectId, runId: null },
            });
          default:
            return Effect.die(`unexpected ${tool} call`);
        }
      });

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [aliasRoot, "alias-project"],
        [path.join(aliasRoot, "nested"), "nested-project"],
        [path.join(aliasRoot, "nested", "not-created", "plan.ts"), "nested-project"],
        [path.join(aliasRoot, "not-created", "plan.ts"), "alias-project"],
        [path.join(aliasRoot, "absent", "plan.ts"), "absent-project"],
        [path.join(aliasRoot, "absent"), "absent-project"],
        [path.join(workspaceRoot, "absent", "plan.ts"), "physical-absent-project"],
        // A link inside an existing project resolves where it points, as for existing files.
        [path.join(home, "app-link", "plan.ts"), "nested-project"],
        [path.join(cwd, "outside", "absent", "new.ts"), "outside-absent-project"],
        [path.join(cwd, "models", "new.ts"), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", "home-project"],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      yield* fs.writeFileString(path.join(workspaceRoot, "notes.md"), "");
      for (const identifier of [
        path.join(cwd, "outside", "new.ts"),
        path.join(workspaceRoot, "notes.md", "child.ts"),
        "00000000-0000-4000-8000-000000000000",
      ]) {
        const notFound = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          withSession,
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
          Effect.flip,
        );
        assert.strictEqual(notFound._tag, "ThreadProjectNotFoundError", identifier);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
        ),
      ),
    ),
);

// The lock is free in every row; a live pid stands in for one reused by another process.
it.effect.each([
  // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
  { name: "a dead pid", pid: 4_194_305 },
  { name: "a live pid", pid: process.pid },
  // A pre-lock record has no owner id; this process started after it was written, so it reused the pid.
  { name: "a pre-lock record's reused pid", pid: process.pid, preLock: true },
])("does not sign in to whatever took over a dead server's port with $name", ({ pid, ...row }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-dead-server-" });
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", dev: false },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      // An owner id skips the legacy liveness probe, so only the lock decides.
      state:
        "preLock" in row
          ? { ...state, pid, startedAt: "2000-01-01T00:00:00.000Z" }
          : { ...state, pid, ownerId: "crashed-owner" },
    });
    let sessionOpened = false;
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.provideService(ThreadToolSessionConnector, () => {
        sessionOpened = true;
        return Effect.die("no session should open");
      }),
      Effect.flip,
    );

    assert.strictEqual(error._tag, "ThreadServerNotRunningError");
    assert.isFalse(sessionOpened);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      oni_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      oni_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "oni_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
  status = "completed",
) => [
  {
    recentRuns: [
      { runId, ordinal: 1, status: "completed" },
      { runId: laterRun, ordinal: 2, status },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect.each([
  { thread: "idle", followWakes: true, reportedRunId: RunId.make("run-2"), given: undefined },
  // The run gave a result before it ended, and the turn its work woke corrected it.
  {
    thread: "idle",
    followWakes: true,
    reportedRunId: RunId.make("run-2"),
    given: { head: "draft" },
  },
  // Work already running is not the sent run's, but the result a turn it woke gives still is.
  { thread: "busy", followWakes: false, reportedRunId: runId, given: undefined },
])(
  "--wait on the $thread thread lasts until background work the agent waits on wakes it and that run ends",
  ({ followWakes, reportedRunId, given }) =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const { tools, calls } = scriptedTools({
        oni_thread_wait: [
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            ...(given === undefined ? {} : { output: given }),
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
          // The wake run gave the result the sent run was asked for.
          { threadId, runId, status: "completed", timedOut: false, output: { head: "abc" } },
        ],
        // The wake run starts from a notification, which the messages view leaves out.
        oni_thread_read: laterRunReads(wakeRun, []),
      });

      const outcome = yield* waitForRun(tools, threadId, runId, followWakes, true);

      assert.deepStrictEqual(
        calls.filter((entry) => entry.tool === "oni_thread_wait").map((entry) => entry.args),
        [
          { threadId, runId, timeoutMs: 15_000 },
          { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
          { threadId, runId, timeoutMs: 1 },
        ],
      );
      assert.deepStrictEqual(outcome, {
        type: "ended",
        runId: reportedRunId,
        status: "completed",
        output: { head: "abc" },
      });
    }),
);

/** A slice of a wait on the sent run after it completed. */
const completedSlice = (slice: { readonly timedOut: boolean; readonly output?: unknown }) => ({
  threadId,
  runId,
  status: "completed",
  ...slice,
});

it.effect.each([
  {
    name: "takes the result from a slice the thread's other work outlasts",
    slices: [{ timedOut: true, output: { head: "abc" } }],
    reads: [],
    output: { head: "abc" },
  },
  {
    name: "waits for the result while a turn after the run is running",
    slices: [{ timedOut: true }, { timedOut: true }, { timedOut: false, output: { head: "abc" } }],
    reads: [
      ...laterRunReads(RunId.make("run-2"), [], "running"),
      ...laterRunReads(RunId.make("run-2"), []),
    ],
    output: { head: "abc" },
  },
  {
    // Work already running outlasts the slice; it and the request it waits on are not the run's.
    name: "returns without the result once no turn after the run is running",
    slices: [{ timedOut: true }, { timedOut: false }],
    reads: [
      { recentRuns: [{ runId, ordinal: 1, status: "completed" }] },
      { thread: { pendingRequestCount: 1 } },
    ],
    output: undefined,
  },
])("--wait on a busy thread $name", ({ slices, reads, output }) =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      oni_thread_wait: [completedSlice({ timedOut: false }), ...slices.map(completedSlice)],
      oni_thread_read: reads,
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId, false, true), {
      type: "ended",
      runId,
      status: "completed",
      ...(output === undefined ? {} : { output }),
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        oni_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        oni_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      oni_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      oni_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.each([
  [{ type: "assistant_message" }, "assistant"],
  [{ type: "user_message", createdBy: "user" }, "user"],
  [{ type: "user_message", createdBy: "agent" }, "agent"],
  [{ type: "user_message", createdBy: "system" }, "system"],
  [{ type: "user_message" }, "user"],
] as const)("show labels %j as %s", (item, role) => {
  assert.strictEqual(messageRole(item), role);
});

it.effect("configure sets the model, then prints what the thread now uses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-thread-configure-" });
    const statePath = path.join(baseDir, "userdata", "server-runtime.json");
    yield* acquireOwnedServer(statePath);
    yield* persistServerRuntimeState({
      path: statePath,
      state: {
        ...(yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", dev: false },
          port: 3_773,
        })),
        ownerId: "test-owner",
      },
    });
    const calls: Array<unknown> = [];
    let modelSelection: unknown = { instanceId: "codex", model: "gpt-5.4" };
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "configure",
      threadId,
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--option",
      "reasoningEffort=high",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool !== "oni_thread_configure") return Effect.die(`unexpected ${tool} call`);
        calls.push(args);
        const input = args as { readonly modelSelection?: unknown };
        if (input.modelSelection !== undefined) {
          modelSelection = input.modelSelection;
          return Effect.succeed({ structuredContent: { sequence: 3 } });
        }
        return Effect.succeed({
          structuredContent: {
            threadId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
      }),
    );
    assert.deepStrictEqual(calls, [
      {
        threadId,
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.5",
          options: [{ id: "reasoningEffort", value: "high" }],
        },
      },
      { threadId },
    ]);
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "codex/gpt-5.5  reasoningEffort=high");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ONICODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      oni_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves oni_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "oni-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "oni-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "onicode/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "onicode/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ oni_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    const worktreeAlias = path.join(root, "worktree-alias");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, worktreeAlias, "junction"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample], worktreeAlias, "pkg/not-created/yet.ts"),
      sample,
    );
    // A link inside another project's folder resolves where it points, created or not.
    const host = project("project-host", path.join(root, "host"));
    yield* fileSystem.makeDirectory(host.workspaceRoot);
    const hostLink = path.join(yield* fileSystem.realPath(host.workspaceRoot), "worktree-link");
    yield* Effect.promise(() => NodeFSP.symlink(worktree, hostLink, "junction"));
    for (const file of ["index.ts", "not-created.ts"]) {
      assert.deepStrictEqual(
        yield* resolveFrom([sample, host], root, path.join(hostLink, "pkg", file)),
        sample,
        file,
      );
    }
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    const aliasRoot = path.join(root, "sample-alias");
    yield* Effect.promise(() => NodeFSP.symlink(repo, aliasRoot, "junction"));
    const alias = project("project-alias", aliasRoot);
    const nested = project("project-nested", path.join(repo, "pkg"));
    assert.deepStrictEqual(
      yield* resolveFrom([sample, alias, nested], path.join(worktree, "pkg")),
      nested,
    );
    const aliased = yield* Effect.flip(resolveFrom([sample, alias], worktree));
    assert.strictEqual(aliased._tag, "ThreadUsageError");
    assert.include(aliased.message, "sample (project-sample)");
    assert.include(aliased.message, "sample-alias (project-alias)");

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
