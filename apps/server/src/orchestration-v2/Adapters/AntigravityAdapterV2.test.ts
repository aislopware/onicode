// oxlint-disable effecttsgo/node-builtin-import -- Tests run the native status fixture on a loopback HTTP server.
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ChatFileAttachment,
  EnvironmentId,
  MessageId,
  NodeId,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@onicode/contracts";
import { resolveSelfInvocation } from "@onicode/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@onicode/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import * as TestProviderHost from "@onicode/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@onicode/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { codeModeThreadDirs } from "../../codeMode/codeModePaths.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as McpBridgeReadiness from "../../mcp/McpBridgeReadiness.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@onicode/provider-core/server/ProviderContinuationRequests";
import {
  type AntigravityAdapterV2Options,
  type AntigravityAdapterV2RuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
});

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  it.effect("loads Onicode as a profile plugin", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* flavor.onicodeDelivery!, "plugin");
    }),
  );

  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    // Launched children run beside the parent, which works on instead of waiting.
    assert.isTrue(batch?.background);
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    // Permission prompts carry the launch; later updates for the same call do not.
    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "35bea692fa95447fbdae6333fec5515f",
      title: "Run invoke_subagent?",
      kind: "other",
      status: "pending",
      data: {
        rawInput: {
          Subagents: [{ TypeName: "research", Role: "Readme Reader", Prompt: "Read README.md" }],
        },
      },
    });
    assert.isUndefined(launch?.background);
    assert.equal(launch?.title, "Readme Reader");
    assert.equal(launch?.prompt, "Read README.md");

    // agy 1.5.x auto-approves one subagent per call with a flat input.
    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "call_16976942396429577770",
      title: "Run invoke_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Read README.md" },
      },
    });
    assert.equal(single?.status, "running");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Read README.md");
  });

  it("classifies sign-in and transport prompt failures", () => {
    const signIn = flavor.promptFailure?.(
      new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: "no browser",
      }),
    );
    assert.equal(signIn?.class, "permission_error");

    const noBrowser = flavor.promptFailure?.(
      EffectAcpErrors.AcpRequestError.internalError("No browser is available here to sign in."),
    );
    assert.equal(noBrowser?.class, "permission_error");
    assert.equal(noBrowser?.code, "-32603");

    const auth = flavor.promptFailure?.(
      new EffectAcpErrors.AcpRequestError({ code: -32000, errorMessage: "Auth required" }),
    );
    assert.equal(auth?.class, "permission_error");
    assert.equal(auth?.code, "-32000");

    const transport = flavor.promptFailure?.(
      new EffectAcpErrors.AcpTransportError({ detail: "pipe closed", cause: "EOF" }),
    );
    assert.equal(transport?.class, "transport_error");

    const provider = flavor.promptFailure?.(
      EffectAcpErrors.AcpRequestError.internalError("upstream error"),
    );
    assert.equal(provider?.class, "provider_error");
    assert.equal(provider?.code, "-32603");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });
});

describe("AntigravityAdapterV2 reads outside the thread's folders", () => {
  const threadId = ThreadId.make("thread-antigravity-reads");
  const readOf = (path: string): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-read", title: "Read", kind: "read", locations: [{ path }] },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });

  it.effect(
    "follow the mode, ask in Plan, approve only the named paths and refuse one that can't resolve",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-reads-state-" });
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-reads-cwd-" });
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-reads-other-" });
        yield* fs.writeFileString(path.join(elsewhere, "notes.txt"), "notes");
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-test"),
          random: undefined as never,
          fileSystem: undefined as never,
          path: undefined as never,
          host: {
            paths: { stateDir, attachmentsDir: path.join(stateDir, "attachments") },
          } as never,
          selfInvocation: { command: "/opt/onicode/node", entrypoint: undefined },
          makeRuntime: () => Effect.die("not spawned in this test"),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const decide = (
          request: EffectAcpSchema.RequestPermissionRequest,
          policy: {
            readonly runtimeMode: "auto" | "approval-required";
            readonly interactionMode: "default" | "plan";
            readonly cwd?: string;
          },
        ) =>
          flavor.onicodePermission!({ threadId, policy: { cwd, ...policy }, request }).pipe(
            Effect.map((decision) => decision?._tag),
          );
        const outside = readOf(path.join(elsewhere, "notes.txt"));

        assert.isTrue(flavor.claimsPermission?.(outside));
        // An approval covers the paths it names, not every later read.
        assert.deepEqual(
          flavor.answerablePermissionOptions?.(outside).map((option) => option.kind),
          ["allow_once", "reject_once"],
        );
        assert.equal(
          yield* decide(outside, { runtimeMode: "auto", interactionMode: "default" }),
          "Allow",
        );
        assert.equal(
          yield* decide(outside, { runtimeMode: "auto", interactionMode: "plan" }),
          "Ask",
        );
        // A relative path is the session folder's.
        assert.equal(
          yield* decide(readOf("notes.txt"), {
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: elsewhere,
          }),
          "Allow",
        );
        assert.equal(
          yield* decide(readOf(path.join(elsewhere, "notes.txt", "inside")), {
            runtimeMode: "approval-required",
            interactionMode: "default",
          }),
          "Deny",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("AntigravityAdapterV2 push hooks on a direct pull_request_create (#965)", () => {
  const threadId = ThreadId.make("thread-antigravity-push-hooks");
  const policy = {
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    cwd: "/workspace/repo",
  };
  const createRequest = (head?: string): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: {
      toolCallId: "call-pr",
      title: "Run mcp_onicode_onicode_pull_request_create?",
      kind: "execute",
      rawInput: { title: "Add tools", ...(head === undefined ? {} : { head }) },
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  const hookFlavor = (input: {
    readonly fullAccess: boolean;
    readonly hooks: { readonly files: ReadonlyArray<string>; readonly digest: string } | null;
    readonly grants: CodeModeGrants.CodeModeGrants["Service"];
    readonly resolved?: Array<string | undefined>;
  }) =>
    makeAntigravityAcpAdapterFlavor({
      instanceId: ProviderInstanceId.make("antigravity-test"),
      random: undefined as never,
      fileSystem: undefined as never,
      path: undefined as never,
      host: undefined as never,
      selfInvocation: undefined as never,
      makeRuntime: () => Effect.die("not spawned in this test"),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
      pushTarget: {
        resolve: ({ head }) =>
          Effect.sync(() => {
            input.resolved?.push(head);
            return {
              cwd: head === undefined ? "/workspace/repo" : `/workspace/repo-${head}`,
              branch: head ?? "tools",
              fullAccess: input.fullAccess,
            };
          }),
      },
      gitCore: {
        pushHooks: () =>
          Effect.succeed(input.hooks === null ? null : { ...input.hooks, commands: [] }),
      },
      codeModeGrants: input.grants,
    });

  it.effect("asks on Onicode's card, with the hooks, and an accept leaves the grant", () =>
    Effect.gen(function* () {
      const grants = yield* CodeModeGrants.CodeModeGrants;
      const resolved: Array<string | undefined> = [];
      const flavor = hookFlavor({
        fullAccess: false,
        hooks: { files: ["/workspace/repo-tools/.husky/pre-push"], digest: "digest-1" },
        grants,
        resolved,
      });
      const request = createRequest("tools");
      assert.isTrue(flavor.claimsPermission?.(request));
      // "Allow for this thread" would let every later push through unasked.
      assert.deepEqual(
        flavor.answerablePermissionOptions?.(request).map((option) => option.kind),
        ["allow_once", "reject_once"],
      );
      const decision = yield* flavor.onicodePermission!({ threadId, policy, request });
      assert.deepEqual(resolved, ["tools"]);
      assert.strictEqual(decision?._tag, "Ask");
      if (decision?._tag !== "Ask") return;
      assert.deepEqual(decision.card, {
        prompt:
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
        pushHooks: { branch: "tools", files: [".husky/pre-push"], commands: [] },
      });
      yield* decision.onDecision("decline");
      const grant = { threadId, cwd: "/workspace/repo-tools", digest: "digest-1" };
      assert.isFalse(yield* grants.consumePushHooks(grant));
      yield* decision.onDecision("accept");
      assert.isTrue(yield* grants.consumePushHooks(grant));
    }).pipe(Effect.provide(CodeModeGrants.layer)),
  );

  it.effect.each([
    ["the push would run no hook", { fullAccess: false, hooks: null }],
    [
      "the thread has Full access",
      { fullAccess: true, hooks: { files: ["/workspace/repo/.husky/pre-push"], digest: "d" } },
    ],
  ] as const)("leaves the call to the usual approval when %s", ([, setup]) =>
    Effect.gen(function* () {
      const grants = yield* CodeModeGrants.CodeModeGrants;
      const flavor = hookFlavor({ ...setup, grants });
      const decision = yield* flavor.onicodePermission!({
        threadId,
        policy,
        request: createRequest(),
      });
      assert.isUndefined(decision);
    }).pipe(Effect.provide(CodeModeGrants.layer)),
  );

  it.effect("claims no other Onicode tool", () =>
    Effect.gen(function* () {
      const grants = yield* CodeModeGrants.CodeModeGrants;
      const flavor = hookFlavor({ fullAccess: false, hooks: null, grants });
      assert.isFalse(
        flavor.claimsPermission?.({
          ...createRequest(),
          toolCall: { toolCallId: "call-2", title: "Run mcp_onicode_oni_thread_list?" },
        }),
      );
    }).pipe(Effect.provide(CodeModeGrants.layer)),
  );
});

describe("AntigravityAdapterV2 run_code", () => {
  const threadId = ThreadId.make("thread-antigravity-run-code");
  const READ = "return await oni.threads.read({ threadId: 't' });";
  const fullAccess = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace/repo",
  });
  const request = (
    toolCall: Omit<EffectAcpSchema.ToolCallUpdate, "toolCallId">,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "session-1",
    toolCall: { toolCallId: "call-run-code", ...toolCall },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Allow always", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  const titled = (code: unknown, title = "Run mcp_onicode_onicode_run_code?") =>
    request({ kind: "other", title, rawInput: { code, toolSummary: "Read a thread" } });
  const shapes = [
    ["the session route's title", titled(READ, "Run mcp_onicode_run_code")],
    ["the plugin route's title", titled(READ)],
    ...(["onicode", "onicode_onicode"] as const).map(
      (ServerName) =>
        [
          `call_mcp_tool naming ${ServerName}`,
          request({
            kind: "execute",
            title: "MCP Tool run_code",
            rawInput: {
              ServerName,
              ToolName: "run_code",
              Arguments: { code: READ, toolSummary: "Read a thread" },
            },
          }),
        ] as const,
    ),
  ] as const;
  const flavor = makeAntigravityAcpAdapterFlavor({
    instanceId: ProviderInstanceId.make("antigravity-test"),
    random: undefined as never,
    fileSystem: undefined as never,
    path: undefined as never,
    host: undefined as never,
    selfInvocation: undefined as never,
    makeRuntime: () => Effect.die("not spawned in this test"),
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
  });

  it.effect.each(shapes)(
    "claims %s, refuses allow_always, and decides on the whole input without toolSummary",
    ([, shape]) =>
      Effect.gen(function* () {
        assert.isTrue(flavor.claimsPermission?.(shape));
        assert.deepEqual(
          flavor.answerablePermissionOptions?.(shape).map((option) => option.kind),
          ["allow_once", "reject_once"],
        );
        assert.deepEqual(
          yield* flavor.onicodePermission!({ threadId, policy: fullAccess, request: shape }),
          { _tag: "Allow" },
        );
      }),
  );

  it("claims neither run_code inside tool_call nor another Onicode tool", () => {
    assert.isFalse(
      flavor.claimsPermission?.(
        request({
          kind: "other",
          title: "Run mcp_onicode_tool_call?",
          rawInput: { name: "run_code", arguments: { code: READ } },
        }),
      ),
    );
    assert.isFalse(
      flavor.claimsPermission?.(
        request({ kind: "other", title: "Run mcp_onicode_onicode_pull_request_create?" }),
      ),
    );
  });

  it.effect.each([
    { name: "Full access runs it", expected: "Allow", policy: {} },
    {
      name: "Auto asks, as agy's Auto escalates it",
      expected: "Ask",
      policy: { runtimeMode: "auto" },
    },
    {
      name: "Auto-accept edits asks",
      expected: "Ask",
      policy: { runtimeMode: "auto-accept-edits" },
    },
    {
      name: "Approval required asks",
      expected: "Ask",
      policy: { runtimeMode: "approval-required" },
    },
    { name: "Plan asks", expected: "Ask", policy: { interactionMode: "plan" } },
    {
      name: "a read-only sandbox asks",
      expected: "Ask",
      policy: { sandboxPolicy: { type: "readOnly" } },
    },
    {
      name: "approvals off deny what would ask",
      expected: "Deny",
      policy: { runtimeMode: "auto", approvalPolicy: "never" },
    },
    {
      name: "approvals off deny in Approval required",
      expected: "Deny",
      policy: { runtimeMode: "approval-required", approvalPolicy: "never" },
    },
    {
      name: "approvals off still run in Full access",
      expected: "Allow",
      policy: { approvalPolicy: "never" },
    },
  ] as const)("the execute disposition: $name", ({ expected, policy }) =>
    Effect.gen(function* () {
      const decision = yield* flavor.onicodePermission!({
        threadId,
        policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({ ...fullAccess, ...policy }),
        request: titled(READ),
      });
      assert.strictEqual(decision?._tag, expected);
      if (decision?._tag !== "Ask") return;
      // The script-only card: no calls listed, no thread-wide allow, no push hooks.
      assert.deepEqual(decision.card.codeMode, { script: READ, manifest: [] });
      assert.include(decision.card.prompt, READ);
      assert.isUndefined(decision.card.extraOptions);
      assert.isUndefined(decision.card.pushHooks);
      assert.isUndefined(decision.card.pushHooksByCwd);
    }),
  );

  const unreadable = [
    ["a script that is not a string", titled(42)],
    [
      "call_mcp_tool's arguments as a JSON string",
      request({
        kind: "execute",
        title: "MCP Tool run_code",
        rawInput: {
          ServerName: "onicode",
          ToolName: "run_code",
          Arguments: JSON.stringify({ code: READ }),
        },
      }),
    ],
  ] as const;
  it.effect.each(
    unreadable.flatMap(([shape, unread]) =>
      (
        [
          ["Approval required asks", { runtimeMode: "approval-required" }, "Ask"],
          ["Full access runs it", {}, "Allow"],
          [
            "approvals off deny",
            { runtimeMode: "approval-required", approvalPolicy: "never" },
            "Deny",
          ],
        ] as const
      ).map(([mode, policy, expected]) => ({
        name: `${shape}, ${mode}`,
        unread,
        policy,
        expected,
      })),
    ),
  )("an unreadable script follows the execute disposition: $name", ({ unread, policy, expected }) =>
    Effect.gen(function* () {
      assert.isTrue(flavor.claimsPermission?.(unread));
      const decision = yield* flavor.onicodePermission!({
        threadId,
        policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({ ...fullAccess, ...policy }),
        request: unread,
      });
      assert.strictEqual(decision?._tag, expected);
      if (decision?._tag !== "Ask") return;
      // agy may still run what Onicode can't read, so the card shows exactly what it sent.
      assert.isUndefined(decision.card.codeMode);
      assert.include(decision.card.prompt, JSON.stringify(unread.toolCall.rawInput, null, 2));
    }),
  );

  it.effect("appends the docs index only for a runtime with a thread credential", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const appended: Array<string | undefined> = [];
      const index = "Code mode docs: /state/code-mode-docs/b1/index.md";
      const signatures = "# Onicode script functions\nbrowser: ...";
      const coreSignatures = "# Onicode script functions";
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-test"),
        random: undefined as never,
        fileSystem: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: (input) =>
          Effect.sync(() => {
            events.push("spawn");
            appended.push(input.sessionSystemPromptAppend);
            return {} as AcpSessionRuntime.AcpSessionRuntime["Service"];
          }),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        codeModeThread: () =>
          Effect.sync(() => {
            events.push("dirs");
            return {
              docs: "/state/docs",
              spills: "/state/spills",
              media: "/state/media",
              mcpDocs: "/state/mcp-docs",
              index,
              signatures,
              coreSignatures,
            };
          }),
      });
      const start = (capabilities: ReadonlyArray<string> | undefined) =>
        flavor.makeRuntime({
          cwd: "/workspace/repo",
          mcpServers: [],
          threadId,
          mcpCapabilities: capabilities === undefined ? undefined : new Set(capabilities),
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      yield* start(undefined);
      assert.deepEqual(events, ["spawn"]);
      assert.deepEqual(appended, [CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS]);
      yield* start(["code-mode"]);
      assert.deepEqual(events, ["spawn", "dirs", "spawn"]);
      assert.strictEqual(
        appended[1],
        `${CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${coreSignatures}`,
      );
      assert.notInclude(appended[1]!, index);
      // Dynamic UI surface signatures flow through turn appContext rather than the system prompt.
      const withSurfaces = flavor.dynamicAppContext?.({
        appContext: [{ key: "onicode_memory", text: "note" }],
        capabilities: new Set(["code-mode", "browser-use", "device"]),
      });
      const surfaceEntry = withSurfaces?.find((entry) => entry.key === "code_mode_surfaces");
      assert.isDefined(surfaceEntry);
      assert.include(surfaceEntry!.text, "browser");
      assert.include(surfaceEntry!.text, "device");
      assert.isTrue(flavor.trustedAppContextKeys?.has("code_mode_surfaces"));
      // Untrusted caller-supplied code_mode_surfaces is stripped even when no surfaces are enabled.
      assert.deepEqual(
        flavor.dynamicAppContext?.({
          appContext: [{ key: "code_mode_surfaces", text: "spoofed" }],
          capabilities: new Set(["code-mode"]),
        }),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

const layerSession = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("AntigravityAdapterV2 compaction", () => {
  it.live.each([
    { nativeGoals: false, compact: false },
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const goalSupport = yield* Ref.make(false);
        const startupMilestone = yield* Deferred.make<void>();
        const consumeStartupCommands = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  ONICODE_ACP_ANTIGRAVITY: "1",
                  ONICODE_ACP_AVAILABLE_COMMANDS: compact ? "compact" : "",
                  ONICODE_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime) => ({
                ...runtime,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(runtime.drainEvents),
                ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartupCommands).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((command) => command.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const opening = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartupCommands, undefined);
        const session = yield* Fiber.join(opening);
        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: compact ? ["compact"] : ["plan", "logout"],
          cwd: process.cwd(),
        });
        const compactThread = session.compactThread;
        assert.isDefined(compactThread);
        assert.equal(session.providerSession.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Compact the conversation.",
        });
        if (compact) {
          yield* compactThread!(turnInput);
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, compact ? [[{ type: "text", text: "/compact" }]] : []);

        const goalEvents = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* session.startTurn({
          ...turnInput,
          message: { ...turnInput.message, text: "/goal Count to 3" },
        });
        const goals = Array.from(yield* Fiber.join(goalEvents)).flatMap((event) =>
          event.type === "provider_thread.updated" && event.providerThread.goal !== undefined
            ? [event.providerThread.goal]
            : [],
        );
        assert.deepEqual(
          goals,
          nativeGoals ? [{ objective: "Count to 3", status: "active" }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP wait", () => {
  it.live.each(["ready", "stopped"] as const)(
    "keeps another process's cache from releasing a prompt that is $0",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
        yield* fileSystem.writeFileString(
          path.join(profileDirectory, "config", "mcp_config.json"),
          '{"mcpServers":{"slow":{"command":"x"},"disabled":{"disabled":true}}}',
        );
        yield* fileSystem.makeDirectory(
          path.join(profileDirectory, "antigravity-acp", "mcp", "slow"),
          { recursive: true },
        );
        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const requests: Array<string | undefined> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const server = NodeHttp.createServer((request, response) => {
                  requests.push(request.url);
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    JSON.stringify({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.sync(() => {
              server.close();
              server.closeAllConnections();
            }),
        );
        const address = server.address();
        assert.isObject(address);
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const calls: Array<string> = [];
        const inner = {
          prompt: () =>
            Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as RuntimeService;
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: { command: "/opt/onicode/node", entrypoint: undefined },
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        const dispatched = yield* Deferred.make<void>();
        const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
          startImmediately: true,
        });

        yield* Effect.promise(() => checked.promise);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, [
          "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
        ]);

        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
          assert.isTrue(yield* Deferred.isDone(dispatched));
          assert.deepEqual(calls, ["cancel"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "end_turn" });
          assert.lengthOf(requests, 2);
          assert.deepEqual(calls, ["prompt"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each(["ready", "stopped"] as const)(
    "serializes a concurrent steer behind the initial prompt's profile MCP wait when $0",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
        yield* fileSystem.writeFileString(
          path.join(profileDirectory, "config", "mcp_config.json"),
          '{"mcpServers":{"slow":{"command":"x"}}}',
        );
        yield* fileSystem.makeDirectory(
          path.join(profileDirectory, "antigravity-acp", "mcp", "slow"),
          { recursive: true },
        );
        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const server = NodeHttp.createServer((_request, response) => {
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    JSON.stringify({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.sync(() => {
              server.close();
              server.closeAllConnections();
            }),
        );
        const address = server.address();
        assert.isObject(address);
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const delivered: Array<string> = [];
        const inner = {
          prompt: (payload: { readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock> }) =>
            Effect.sync(() => {
              const text = payload.prompt
                .map((block) => (block.type === "text" ? block.text : ""))
                .join("");
              delivered.push(text);
            }).pipe(Effect.as({ stopReason: "end_turn" })),
          cancel: Effect.void,
        } as unknown as RuntimeService;
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-order-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: { command: "/opt/onicode/node", entrypoint: undefined },
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

        const first = yield* Effect.forkChild(
          runtime.prompt({ prompt: [{ type: "text", text: "first" }] }),
          { startImmediately: true },
        );
        yield* Effect.promise(() => checked.promise);
        const steer = yield* Effect.forkChild(
          runtime.prompt({ prompt: [{ type: "text", text: "steer" }] }),
          { startImmediately: true },
        );

        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(first), { stopReason: "cancelled" });
          assert.deepEqual(yield* Fiber.join(steer), { stopReason: "cancelled" });
          assert.deepEqual(delivered, []);
          // A fresh prompt after Stop still runs startup readiness and delivers once ready.
          serverReady = true;
          assert.deepEqual(
            yield* runtime.prompt({ prompt: [{ type: "text", text: "after-stop" }] }),
            { stopReason: "end_turn" },
          );
          assert.deepEqual(delivered, ["after-stop"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(first), { stopReason: "end_turn" });
          assert.deepEqual(yield* Fiber.join(steer), { stopReason: "end_turn" });
          assert.deepEqual(delivered, ["first", "steer"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 plugin route", () => {
  const threadId = ThreadId.make("thread-antigravity-plugin");
  const startPluginRuntime = Effect.fnUntraced(function* (
    profileDirectory: string,
    command: string,
    credential?: {
      readonly mcpProviderSessionId: string;
      readonly mcpSessions: McpProviderSessions.McpProviderSessions["Service"];
      readonly revoked: Array<string>;
    },
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const readiness = yield* McpBridgeReadiness.McpBridgeReadiness;
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    const spawned: Array<NodeJS.ProcessEnv | undefined> = [];
    const prompts: Array<string> = [];
    const inner = {
      prompt: () =>
        Effect.sync(() => prompts.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
      cancel: Effect.void,
    } as unknown as RuntimeService;
    const flavor = makeAntigravityAcpAdapterFlavor({
      instanceId: ProviderInstanceId.make("antigravity-plugin-test"),
      random: undefined as never,
      fileSystem,
      path,
      host: undefined as never,
      selfInvocation: { command, entrypoint: "/opt/onicode/bin.mjs" },
      makeRuntime: (input) =>
        Effect.sync(() => spawned.push(input.processEnvironment)).pipe(Effect.as(inner)),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
      profileDirectory,
      bridgeReadiness: readiness,
      ...(credential === undefined
        ? {}
        : {
            mcpSessions: credential.mcpSessions,
            revokeProviderSession: (id: string) =>
              Effect.sync(() => void credential.revoked.push(id)),
          }),
    });
    const runtime = yield* flavor.makeRuntime({
      cwd: profileDirectory,
      mcpServers: [],
      threadId,
      processEnvironment: { ONICODE_THREAD_ID: threadId },
      ...(credential === undefined
        ? {}
        : { mcpProviderSessionId: credential.mcpProviderSessionId }),
    } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
    return { runtime, spawned, prompts, readiness };
  });

  it.effect("writes Onicode's plugin only when it changes and marks the process it spawns", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const config = path.join(profileDirectory, "config", "plugins", "onicode", "mcp_config.json");
      const inode = fileSystem.stat(config).pipe(Effect.map((info) => Option.getOrThrow(info.ino)));

      const first = yield* startPluginRuntime(profileDirectory, "/opt/onicode/node");
      assert.deepEqual(
        JSON.parse(
          yield* fileSystem.readFileString(
            path.join(profileDirectory, "config", "plugins", "onicode", "plugin.json"),
          ),
        ),
        { name: "onicode" },
      );
      assert.deepEqual(JSON.parse(yield* fileSystem.readFileString(config)), {
        mcpServers: {
          onicode: {
            command: "/opt/onicode/node",
            args: ["/opt/onicode/bin.mjs", "acp-mcp-bridge"],
            env: { ELECTRON_RUN_AS_NODE: "1", ONICODE_ACP_MCP_ROUTE: "plugin" },
            timeoutSeconds: 3900,
          },
        },
      });
      const environment = first.spawned[0]!;
      assert.equal(environment.ONICODE_THREAD_ID, threadId);
      assert.equal(environment.ONICODE_ACP_MCP_PLUGIN, "1");
      assert.match(environment.ONICODE_ACP_MCP_GENERATION!, /^[0-9a-f-]{36}$/u);
      const written = yield* inode;

      const second = yield* startPluginRuntime(profileDirectory, "/opt/onicode/node");
      assert.equal(yield* inode, written);
      assert.notEqual(
        second.spawned[0]!.ONICODE_ACP_MCP_GENERATION,
        environment.ONICODE_ACP_MCP_GENERATION,
      );

      // An app update moves the executable.
      yield* startPluginRuntime(profileDirectory, "/Applications/Onicode.app/node");
      assert.notEqual(yield* inode, written);
      assert.include(yield* fileSystem.readFileString(config), "/Applications/Onicode.app/node");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, McpBridgeReadiness.layer),
      ),
    ),
  );

  it.effect(
    "prompts once agy has listed Onicode's tools and fails the turn after 20 s without",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const { runtime, spawned, prompts, readiness } = yield* startPluginRuntime(
          profileDirectory,
          "/opt/onicode/node",
        );
        const generation = spawned[0]!.ONICODE_ACP_MCP_GENERATION!;

        const waiting = yield* Effect.forkChild(runtime.prompt({ prompt: [] } as never), {
          startImmediately: true,
        });
        yield* TestClock.adjust("19 seconds");
        // A replaced process's listing does not count.
        yield* readiness.markListed(threadId, "generation-of-another-process");
        yield* TestClock.adjust("1 second");
        const failure = yield* Fiber.join(waiting).pipe(Effect.flip);
        assert.deepInclude(failure, {
          _tag: "AcpTransportError",
          detail: "Antigravity did not load Onicode's tools within 20 s.",
        });
        assert.deepEqual(prompts, []);

        yield* readiness.markListed(threadId, generation);
        assert.deepEqual(yield* runtime.prompt({ prompt: [] } as never), {
          stopReason: "end_turn",
        });
        assert.deepEqual(yield* runtime.prompt({ prompt: [] } as never), {
          stopReason: "end_turn",
        });
        assert.deepEqual(prompts, ["prompt", "prompt"]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, McpBridgeReadiness.layer),
        ),
      ),
  );
  it.effect("revokes a replaced credential once the restarted process lists its tools", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const revoked: Array<string> = [];
      const start = (mcpProviderSessionId: string) =>
        startPluginRuntime(profileDirectory, "/opt/onicode/node", {
          mcpProviderSessionId,
          mcpSessions,
          revoked,
        });
      const listedPrompt = Effect.fnUntraced(function* (
        started: Effect.Success<ReturnType<typeof start>>,
      ) {
        yield* started.readiness.markListed(
          threadId,
          started.spawned[0]!.ONICODE_ACP_MCP_GENERATION!,
        );
        yield* started.runtime.prompt({ prompt: [] } as never);
      });

      yield* listedPrompt(yield* start("credential-a"));
      assert.equal(yield* mcpSessions.pinnedCredential(threadId), "credential-a");
      assert.deepEqual(revoked, []);

      // A re-issue leaves credential-a to the live process until the next one lists.
      yield* mcpSessions.deferRevocation(threadId, "credential-a", Number.MAX_SAFE_INTEGER);
      const restarted = yield* start("credential-b");
      assert.equal(yield* mcpSessions.pinnedCredential(threadId), "credential-b");
      assert.deepEqual(revoked, []);
      assert.equal(yield* mcpSessions.rotationState(threadId), "rotate");
      yield* listedPrompt(restarted);
      assert.deepEqual(revoked, ["credential-a"]);
      assert.equal(yield* mcpSessions.rotationState(threadId), "none");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          McpBridgeReadiness.layer,
          McpProviderSessions.layer,
        ),
      ),
    ),
  );
});

describe("AntigravityAdapterV2 plugin MCP wait", () => {
  it.live("holds the first prompt until a profile plugin's MCP server is ready", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const pluginDirectory = path.join(profileDirectory, "config", "plugins", "slowprobe");
      yield* fileSystem.makeDirectory(pluginDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(pluginDirectory, "plugin.json"),
        '{"name":"slowprobe"}',
      );
      yield* fileSystem.writeFileString(
        path.join(pluginDirectory, "mcp_config.json"),
        '{"mcpServers":{"srv":{"command":"x"}}}',
      );
      const checked = Promise.withResolvers<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer((_request, response) => {
                response.setHeader("Content-Type", "application/json");
                // agy names a plugin's server `<plugin>_<server>` in its MCP states.
                response.end(
                  JSON.stringify({
                    states: [
                      {
                        spec: { serverName: "slowprobe_srv" },
                        status: "MCP_SERVER_STATUS_PENDING",
                      },
                    ],
                  }),
                );
                checked.resolve();
              });
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.close();
            server.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const calls: Array<string> = [];
      const inner = {
        prompt: () =>
          Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
        cancel: Effect.sync(() => void calls.push("cancel")),
      } as unknown as RuntimeService;
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-plugin-mcp-wait-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: { command: "/opt/onicode/node", entrypoint: undefined },
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            assert.isDefined(profileMcpLogFile);
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return inner;
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }), {
        startImmediately: true,
      });

      yield* Effect.raceFirst(
        Effect.promise(() => checked.promise),
        Fiber.await(prompt),
      );
      assert.deepEqual(calls, []);
      yield* runtime.cancel;
      yield* Fiber.join(prompt);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-sign-in");
      const error = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* SecureRandom.SecureRandom;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1", ONICODE_ACP_REQUEST_LOG_PATH: requestLog },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const requests = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: {
                clientCapabilities?: { fs?: unknown };
                clientInfo?: { name?: string };
                additionalDirectories?: unknown;
              };
            },
        );
      const initialize = requests.find((request) => request.method === "initialize");
      // agy runs shell commands from its lexicographically first root, so attachments
      // must reach it through client reads, never as an extra workspace root.
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "onicode");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
      const relativeInside = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join("src", "inside.ts") },
        context("fs/read_text_file"),
      );
      assert.equal(relativeInside.content, "inside");
      const dotDotFile = path.join(workspace, "..notes.txt");
      yield* fileSystem.writeFileString(dotDotFile, "dotdot");
      const dotDotRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: dotDotFile },
        context("fs/read_text_file"),
      );
      assert.equal(dotDotRead.content, "dotdot");
      const relativeEscape = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.relative(workspace, outsideFile) },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(relativeEscape), "a relative path escaping cwd is denied");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1", ONICODE_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), JSON.stringify(documentPath).slice(1, -1));
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  it.effect("completes a silent prompt whose session log already records the finished reply", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-silent-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const appendStep = (type: number, status: number, payload: string) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
            .run(type, status, Buffer.from(payload));
        } finally {
          database.close();
        }
      };
      // USER_INPUT before the prompt, so the outcome check reads only this turn's steps.
      appendStep(14, 3, "Summarize the README.");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const replied = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-silent-reply-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1", ONICODE_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // The reply streams and the session log records it DONE; session/prompt never answers.
              prompt: (request, promptOptions) =>
                Effect.gen(function* () {
                  const fiber = yield* runtime
                    .prompt(request, promptOptions)
                    .pipe(Effect.forkChild);
                  yield* Deferred.await(promptOptions!.dispatched!);
                  yield* sessionUpdate!(
                    normalizeAntigravitySessionUpdate({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "The README describes Onicode." },
                      },
                    }),
                  );
                  appendStep(15, 3, "The README describes Onicode.");
                  yield* Deferred.succeed(replied, undefined);
                  return yield* Fiber.join(fiber);
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const threadId = ThreadId.make("thread-antigravity-silent-reply");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-reply"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* session.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* session
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(replied);
      // Exactly the deadline: a longer jump would also fire the outcome check's own timeout.
      yield* TestClock.adjust("15 minutes");
      const ended = Option.getOrUndefined(yield* Fiber.join(terminal));
      assert.equal(
        ended?.type === "turn.terminal" && ended.status,
        "completed",
        ended?.type === "turn.terminal" ? ended.failure?.message : undefined,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-antigravity-html-render"),
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer antigravity-html-render-token",
        browserToolsAvailable: true,
      });
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const telemetry = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Telemetry",
        height: 411,
      };
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_onicode_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...telemetry, toolSummary: "Render telemetry" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, telemetry, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "onicode.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "onicode.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "onicode.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "onicode.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "onicode.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, telemetry), undefined);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("surfaces generated and viewed image paths", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-send-and-images-test");
      const threadId = ThreadId.make("thread-antigravity-send-and-images");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "generated-image",
                    title: "Running generate_image",
                    kind: "other",
                    status: "completed",
                    rawInput: { Prompt: "Draw a scooter" },
                    rawOutput: {
                      imageName: "result",
                      imagePath: "file:///workspace/brain/result%20image.png",
                    },
                  });
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "read-image-path",
                    title: "Running read_file",
                    kind: "read",
                    status: "completed",
                    rawInput: { Path: "/workspace/shot-path.png" },
                  });
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "view-image-abs",
                    title: "Running view_file",
                    kind: "other",
                    status: "completed",
                    rawInput: { AbsolutePath: "/workspace/shot-abs.png" },
                  });
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "view-image-snake",
                    title: "Running client_view_file",
                    kind: "read",
                    status: "completed",
                    rawInput: { absolute_path: "/workspace/shot-snake.png" },
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-send-images"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageText: "send draft and draw",
        }),
      );
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const dynamicTool = (nativeId: string) => {
        const event = events.findLast(
          (candidate) =>
            candidate.type === "turn_item.updated" &&
            candidate.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? event.turnItem
          : undefined;
      };

      assert.equal(
        dynamicTool("generated-image")?.viewedImagePath,
        "/workspace/brain/result image.png",
      );
      assert.equal(dynamicTool("read-image-path")?.viewedImagePath, "/workspace/shot-path.png");
      assert.equal(dynamicTool("view-image-abs")?.viewedImagePath, "/workspace/shot-abs.png");
      assert.equal(dynamicTool("view-image-snake")?.viewedImagePath, "/workspace/shot-snake.png");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers Onicode MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptIndex = 0;
        let turn1Epoch: number | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    promptIndex += 1;
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate === undefined
                        ? Effect.die("the adapter must handle session updates")
                        : sessionUpdate(
                            normalizeAntigravitySessionUpdate({
                              sessionId: "mock-session-1",
                              update,
                            }),
                          );
                    const startTool = (
                      toolCallId: string,
                      toolName: string,
                      rawInput: Record<string, unknown>,
                    ) =>
                      send({
                        sessionUpdate: "tool_call",
                        toolCallId,
                        title: `Run mcp_onicode_${toolName}`,
                        kind: "other",
                        status: "in_progress",
                        rawInput,
                      });
                    const updateTool = (
                      toolCallId: string,
                      status: "in_progress" | "completed" | "failed",
                      rawOutput?: unknown,
                    ) =>
                      send({
                        sessionUpdate: "tool_call_update",
                        toolCallId,
                        status,
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    const recordSend = (message: string) =>
                      mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message },
                        { sentMessage: message },
                      );

                    if (promptIndex === 2) {
                      // A Turn 1 handler finishing after Turn 1 closed must be rejected by epoch.
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message: unfinishedText },
                        { sentMessage: unfinishedText },
                        { epoch: turn1Epoch },
                      );
                      yield* startTool("turn2-leaked-check", "send_to_user", {
                        message: unfinishedText,
                      });
                      yield* updateTool("turn2-leaked-check", "completed", "Summary of turn 2");
                      return { stopReason: "end_turn" as const };
                    }

                    turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);

                    // agy 1.5.x adds toolSummary and omits output on completion, then may replay.
                    yield* startTool("send-empty", "send_to_user", {
                      message: statusUpdate,
                      toolSummary: "Send status update",
                    });
                    yield* recordSend(statusUpdate);
                    yield* updateTool("send-empty", "completed");
                    yield* updateTool("send-empty", "in_progress");
                    yield* updateTool("send-empty", "completed", "Summary replay");

                    // Streaming output during in_progress still drains on completion.
                    yield* startTool("send-streaming", "send_to_user", { message: inProgressText });
                    yield* recordSend(inProgressText);
                    yield* updateTool("send-streaming", "in_progress", {
                      sentMessage: inProgressText,
                    });
                    yield* updateTool("send-streaming", "completed", {
                      sentMessage: inProgressText,
                    });
                    yield* startTool("send-streaming-unpublished", "send_to_user", {
                      message: inProgressText,
                    });
                    yield* updateTool("send-streaming-unpublished", "completed");

                    // Explicit MCP error preserves diagnostic content across summary replays.
                    yield* startTool("send-errored", "send_to_user", { message: "Denied" });
                    yield* updateTool("send-errored", "completed", {
                      result: {
                        isError: true,
                        structuredContent: { sentMessage: "Denied" },
                        content: [{ type: "text", text: "Denied by policy" }],
                      },
                    });
                    yield* updateTool("send-errored", "completed", "Summary of denied");

                    // Initial miss -> late explicit success or error still drains its new record.
                    yield* startTool("send-late", "send_to_user", { message: lateText });
                    yield* updateTool("send-late", "completed");
                    yield* recordSend(lateText);
                    yield* updateTool("send-late", "completed", { sentMessage: lateText });
                    yield* startTool("send-late-unpublished", "send_to_user", {
                      message: lateText,
                    });
                    yield* updateTool("send-late-unpublished", "completed");

                    yield* startTool("send-late-error", "send_to_user", { message: lateErrorText });
                    yield* updateTool("send-late-error", "completed");
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "send_to_user",
                      { message: lateErrorText },
                      { isError: true },
                    );
                    yield* updateTool("send-late-error", "completed", {
                      result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
                    });
                    yield* startTool("send-late-error-sibling", "send_to_user", {
                      message: lateErrorText,
                    });
                    yield* updateTool("send-late-error-sibling", "completed");

                    // Empty-input completion that misses still recovers once a later completion brings arguments,
                    // and replacing arguments on the same call ID re-matches against the new arguments.
                    yield* startTool("send-late-args", "send_to_user", {});
                    yield* recordSend("First args");
                    yield* updateTool("send-late-args", "completed");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "First args" },
                    });
                    yield* recordSend("Second args");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "Second args" },
                      rawOutput: "Summary of second",
                    });

                    // Bare failure without reported output must not consume a sibling call's cached result.
                    yield* startTool("send-bare-fail", "send_to_user", { message: "Shared ready" });
                    yield* startTool("send-bare-fail-sibling", "send_to_user", {
                      message: "Shared ready",
                    });
                    yield* recordSend("Shared ready");
                    yield* updateTool("send-bare-fail", "failed");
                    yield* updateTool("send-bare-fail-sibling", "completed");

                    // preview_recording_stop recovers its recording id.
                    yield* startTool("recording-stop", "preview_recording_stop", {
                      toolSummary: "Stop preview recording",
                    });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_recording_stop",
                      {},
                      { id: `${threadId}-rec-1` },
                    );
                    yield* updateTool("recording-stop", "completed");

                    // The agent offloads a screenshot and completes the call with no result.
                    yield* startTool("snapshot", "preview_snapshot", { includeImage: true });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_snapshot",
                      { includeImage: true },
                      { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
                    );
                    yield* updateTool("snapshot", "completed");

                    // Recovered screenshots stay with the turn, so their bytes are bounded.
                    for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                      yield* startTool(`large-${tabId}`, "preview_snapshot", { tabId });
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "preview_snapshot",
                        { tabId },
                        { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                      );
                      yield* updateTool(`large-${tabId}`, "completed");
                    }

                    // Unfinished call projected at turn end must not claim or leak to Turn 2.
                    yield* startTool("send-unfinished", "send_to_user", {
                      message: unfinishedText,
                    });
                    yield* recordSend(unfinishedText);

                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-antigravity-mcp-result"),
          threadId,
          providerSessionId: "mcp-session-antigravity-mcp-result",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer test-token",
          browserToolsAvailable: false,
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-mcp-result"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now,
                ordinal,
                modelSelection,
              }),
            );
            return Array.from(
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
          });
        const turn1Events = yield* runTurn(1);
        const turn2Events = yield* runTurn(2);
        const toolIn = (events: ReadonlyArray<(typeof turn1Events)[number]>, nativeId: string) => {
          const event = events.findLast(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? event.turnItem
            : undefined;
        };
        const tool = (nativeId: string) => toolIn(turn1Events, nativeId);

        const sendEmptyUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-empty" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          sendEmptyUpdates.map((update) => sentMessageFromToolItem(update)),
          [statusUpdate, statusUpdate],
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming")!), inProgressText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming-unpublished")!), undefined);
        const erroredUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-errored" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.strictEqual(erroredUpdates.length, 2);
        for (const update of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(update.output)?.isError, true);
          assert.include(JSON.stringify(update.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(update), undefined);
        }
        assert.strictEqual(sentMessageFromToolItem(tool("send-late")!), lateText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-unpublished")!), undefined);
        const lateErrorSibling = tool("send-late-error-sibling");
        assert.isDefined(lateErrorSibling);
        assert.strictEqual(lateErrorSibling.status, "completed");
        assert.strictEqual(lateErrorSibling.output, undefined);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-args")!), "Second args");
        assert.strictEqual(
          sentMessageFromToolItem(tool("send-bare-fail-sibling")!),
          "Shared ready",
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-unfinished")!), undefined);
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn2Events, "turn2-leaked-check")!),
          undefined,
        );
        assert.strictEqual(
          previewRecordingIdFromToolItem(tool("recording-stop")!),
          `${threadId}-rec-1`,
        );
        assert.deepEqual(toolOutputImages(tool("snapshot")?.output), [
          { mimeType: "image/png", data: "AAAA" },
        ]);
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((tabId) =>
            toolOutputImages(tool(`large-${tabId}`)?.output).map((image) => image.data?.length),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    /** The first prompt waits here after its initial updates, before its last reply. */
    readonly afterInitialToolCalls?: Effect.Effect<void>;
    readonly isRuntimeOutdated?: AntigravityAdapterV2Options["isRuntimeOutdated"];
    readonly credentialRotation?: Parameters<
      typeof makeAcpAdapterV2
    >[0]["flavor"]["credentialRotation"];
    readonly promptCapabilities?: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
    /** The host offers no continuation runs, so post-settle wakes are off. */
    readonly withoutContinuation?: boolean;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly localHttpPort?: number;
    readonly onCancel?: () => Effect.Effect<void>;
    readonly afterPromptWireSettled?: () => Effect.Effect<void>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly steerDispatchGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Finalization pauses here between marking the turn finalized and clearing it. */
    readonly finalizeGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Trailing transcript reads pause here while holding transcriptDrainPermit. */
    readonly trailingTranscriptGate?: {
      readonly armed: Ref.Ref<boolean>;
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      readonly reconcileChecked: Deferred.Deferred<void>;
    };
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const spawnedRuntimes: Array<{
    readonly resumeSessionId: string | undefined;
    readonly runtime: RuntimeService;
  }> = [];
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
  let outgoingResponse: AntigravityAdapterV2RuntimeInput["onOutgoingResponse"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    ...(options?.withoutContinuation === true
      ? {}
      : {
          continuationRequests: {
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Effect.sync(() => void offers.push(request)),
          },
        }),
    makeRuntime: (input) => {
      terminate = input.onTermination;
      outgoingResponse = input.onOutgoingResponse;
      return Effect.gen(function* () {
        if (options?.localHttpPort !== undefined && input.profileMcpLogFile !== undefined) {
          yield* fileSystem.makeDirectory(path.dirname(input.profileMcpLogFile), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            input.profileMcpLogFile,
            `I1209 12:00:00.000000 50 server.go:1427] Language server listening on random port at ${options.localHttpPort} for HTTP\n`,
          );
        }
        return yield* makeAntigravityAcpRuntime({
          ...input,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: input.cwd,
            env: {
              ONICODE_ACP_ANTIGRAVITY: "1",
              ...(steering === undefined
                ? {}
                : { ONICODE_ACP_AGENT_VERSION: steering.agentVersion }),
            },
          },
        }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
      }).pipe(
        Effect.orDie,
        Effect.map((runtime): RuntimeService => {
          const promptCapabilities = options?.promptCapabilities;
          const wrapped: RuntimeService = {
            ...runtime,
            ...(promptCapabilities === undefined
              ? {}
              : {
                  start: () =>
                    runtime.start().pipe(
                      Effect.map((started) => ({
                        ...started,
                        initializeResult: {
                          ...started.initializeResult,
                          agentCapabilities: {
                            ...started.initializeResult.agentCapabilities,
                            promptCapabilities,
                          },
                        },
                      })),
                    ),
                }),
            cancel: Effect.sync(() => {
              cancels += 1;
            }).pipe(Effect.andThen(options?.onCancel?.() ?? Effect.void)),
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                requestPermission = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            prompt: (payload, promptOptions) =>
              Effect.gen(function* () {
                prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
                if (prompts.length > 1 && options?.steerDispatchGate !== undefined) {
                  yield* Deferred.succeed(options.steerDispatchGate.reached, undefined);
                  yield* Deferred.await(options.steerDispatchGate.release);
                }
                if (promptOptions?.dispatched !== undefined) {
                  yield* Deferred.succeed(promptOptions.dispatched, undefined);
                }
                if (prompts.length > 1) {
                  yield* Deferred.succeed(steered, undefined);
                  if (options?.onSteerPrompt !== undefined) {
                    const handled = yield* options.onSteerPrompt({
                      attempt: prompts.length - 1,
                      prompt: payload.prompt,
                      send,
                    });
                    if (handled !== undefined) return handled;
                  }
                  yield* Deferred.await(releaseSteer);
                  return { stopReason: "end_turn" as const };
                }
                if (options?.initialToolCalls !== undefined) {
                  for (const toolUpdate of options.initialToolCalls) {
                    yield* send(toolUpdate);
                  }
                  if (options.afterInitialToolCalls !== undefined) {
                    yield* options.afterInitialToolCalls;
                  }
                } else {
                  yield* send(
                    detachedChildProfile === undefined
                      ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                      : {
                          sessionUpdate: "tool_call",
                          toolCallId: "call_research",
                          kind: "other",
                          title: "Run invoke_subagent",
                          status: "completed",
                          rawInput: {
                            TypeName: "research",
                            Role: "Researcher",
                            Prompt: "Read it",
                          },
                        },
                  );
                }
                if (options?.skipInitialReply !== true) {
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "I'll render once the fetch finishes." },
                  });
                }
                if (options?.skipInitialUsage !== true) yield* send(usage);
                if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
                return { stopReason: "end_turn" as const };
              }),
          };
          spawnedRuntimes.push({ resumeSessionId: input.resumeSessionId, runtime: wrapped });
          return wrapped;
        }),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(options?.isRuntimeOutdated === undefined
      ? {}
      : { isRuntimeOutdated: options.isRuntimeOutdated }),
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const finalizeGate = options?.finalizeGate;
  const trailingTranscriptGate = options?.trailingTranscriptGate;
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: crypto,
          fileSystem: yield* FileSystem.FileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...(options?.credentialRotation === undefined
              ? {}
              : { credentialRotation: options.credentialRotation }),
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
            ...(finalizeGate === undefined
              ? {}
              : {
                  executedModel: () =>
                    Deferred.succeed(finalizeGate.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizeGate.release)),
                      Effect.as(undefined),
                    ),
                }),
            ...(trailingTranscriptGate === undefined
              ? {}
              : {
                  ...(baseFlavor.readSubagentTranscript === undefined
                    ? {}
                    : {
                        readSubagentTranscript: (readInput) =>
                          Effect.gen(function* () {
                            if (
                              readInput.finalize &&
                              (yield* Ref.get(trailingTranscriptGate.armed))
                            ) {
                              yield* Ref.set(trailingTranscriptGate.armed, false);
                              yield* Deferred.succeed(trailingTranscriptGate.reached, undefined);
                              yield* Deferred.await(trailingTranscriptGate.release);
                            }
                            return yield* baseFlavor.readSubagentTranscript!(readInput);
                          }),
                      }),
                  ...(baseFlavor.subagentsOutlivingPrompt === undefined
                    ? {}
                    : {
                        subagentsOutlivingPrompt: (queryInput) =>
                          baseFlavor.subagentsOutlivingPrompt!(queryInput).pipe(
                            Effect.tap((working) =>
                              Effect.gen(function* () {
                                if (
                                  working.atWork.length > 0 &&
                                  (yield* Deferred.isDone(trailingTranscriptGate.reached))
                                ) {
                                  yield* Deferred.succeed(
                                    trailingTranscriptGate.reconcileChecked,
                                    undefined,
                                  );
                                }
                              }),
                            ),
                          ),
                      }),
                }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
            ...(options?.afterPromptWireSettled === undefined
              ? {}
              : { afterPromptWireSettled: options.afterPromptWireSettled }),
            onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: options?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  /** `"server"` is a wake Onicode sends, such as a delegated task's report. */
  const startTurn = (ordinal: number, continuation: boolean | "server") =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation === "server"
          ? { createdBy: "agent" as const, creationSource: "server" as const }
          : continuation
            ? { createdBy: "agent" as const, creationSource: "provider" as const }
            : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text: "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    send,
    events,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    acknowledgeOutgoingResponse: (requestId: string) =>
      outgoingResponse?.(requestId) ?? Effect.die("the adapter must expose outgoing response ack"),
    cancels: () => cancels,
    prompts,
    spawnedRuntimes,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const promptEvents = yield* throughTerminal;
      const promptTerminal = promptEvents.at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");
      const startedCommand = promptEvents.find(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(
        startedCommand?.type === "turn_item.updated" &&
          startedCommand.turnItem.type === "command_execution"
          ? startedCommand.turnItem.completionWake
          : undefined,
        "always",
      );

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      // The agent can ask before the app has started the continuation run.
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // The model took 6.7 s to answer the finished command; the run must outlast that silence.
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const finished = continued.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      assert.equal(
        finished?.type === "turn_item.updated" && finished.turnItem.type === "command_execution"
          ? finished.turnItem.completionWake
          : undefined,
        "always",
      );
      assert.lengthOf(offers, 1, "one wake is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.
  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      // Progress keeps a command past the post-settle hold bound, which counts silence only.
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Here is the chart.", "the reply is part of the run");
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.
  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { command, offers, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;

      // A running tool keeps the inactivity watchdog re-armed, so 20 silent minutes do not
      // settle this run on their own.
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "the bounded hold finalizes the turn instead of leaving it running forever",
      );
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0, "a silent command produces no wake on its own");
      const commandItem = [...prompt, ...run].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "completed",
        "the silent command is no longer left as live activity on a settled run",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.
  it.effect.each([
    { case: "separate second wake", batched: false, stalls: false },
    { case: "batched into one wake reply", batched: true, stalls: false },
    { case: "stalled second wake hits quiet limit", batched: false, stalls: true },
  ])(
    "handles two parallel background commands finishing 500 ms apart ($case)",
    ({ batched, stalls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-agy-race-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd1 = {
          toolCallId: "call_gates",
          kind: "execute",
          title: "bin/gates back",
          rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
        } as const;
        const cmd2 = {
          toolCallId: "call_tests",
          kind: "execute",
          title: "bin/session test",
          rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
        } as const;
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;

        // Command 1 finishes and wakes the model.
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH task-1" })}\n`,
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd1,
          status: "completed",
          rawOutput: { output: "ok larastan", exit_code: 0 },
        });

        // 500 ms later, command 2 also finishes while reply 1 is still in flight.
        yield* TestClock.adjust("500 millis");
        yield* writeFile(
          generated("messages"),
          "msg-2.json",
          JSON.stringify({
            id: "msg-2",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-2",
          }),
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd2,
          status: "completed",
          rawOutput: { output: "34 passed", exit_code: 0 },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");

        // Reply 1 streams and ends with usage_update #1.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: batched ? "gates and tests both passed." : "gates passed; waiting for tests.",
          },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("messages"),
          "read.json",
          JSON.stringify({ "msg-1": true, "msg-2": true }),
        );
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          (batched
            ? [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1 + task-2",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates and tests both passed.",
                }),
              ]
            : [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates passed; waiting for tests.",
                }),
                JSON.stringify({
                  step_index: 3,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-2",
                }),
              ]
          ).join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Advance past the 3-second debounce.
        yield* TestClock.adjust("3 seconds");
        if (batched) {
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(JSON.stringify(run), "gates and tests both passed.");
          assert.lengthOf(offers, 0);
          return;
        }

        // Pending wake for command 2 must extend into the 2-minute quiet window before finalizing.
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        if (stalls) {
          yield* TestClock.adjust("2 minutes");
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.lengthOf(offers, 0);
          return;
        }

        // Reply 2 arrives 6 seconds later (9 seconds after usage_update #1).
        yield* TestClock.adjust("6 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 34 tests passed." },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          [
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-1",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "gates passed; waiting for tests.",
            }),
            JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-2",
            }),
            JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "All 34 tests passed.",
            }),
          ].join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(
          JSON.stringify(run),
          "All 34 tests passed.",
          "reply 2 must stay in the same run",
        );
        assert.lengthOf(offers, 0, "the open run needs no continuation");
      }).pipe(Effect.provide(layerSession)),
  );

  // A background command can finish while the initial prompt's final reply is still in flight,
  // so the tool is already `completed` when session/prompt returns end_turn while its wake sits
  // unread in the inbox.

  // agy names its background commands `<session>/task-<n>`; the agent passes that to
  // oni_background_wait, which must not fail since the adapter already holds the run open.

  // `waiting=false` lets the run end while the command keeps running, as with a daemon.
  it.effect("ends the run when oni_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const beforeRelease = yield* run.throughPromptSettled;
      const originalCommandItem = beforeRelease.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isDefined(originalCommandItem);
      const taskIds = ["mock-session-1/task-2"];
      const released = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: false,
      });
      assert.deepEqual(released.matched, taskIds);
      yield* TestClock.adjust("5 seconds");
      const settledEvents = yield* run.throughTerminal;
      const terminal = settledEvents.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(run.cancels(), 0, "releasing a running command must not cancel it");
      const itemAtSettle = [...beforeRelease, ...settledEvents].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(
        itemAtSettle?.type === "turn_item.updated" && itemAtSettle.turnItem.status,
        "running",
        "releasing a running command must not mark its tool row completed before it finishes",
      );

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      const completedUpdate = (yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "completed",
      )).at(-1);
      assert.equal(
        completedUpdate?.type === "turn_item.updated" && completedUpdate.turnItem.id,
        originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        "eventual completion must update the released command's original row",
      );
      assert.include(JSON.stringify(completedUpdate), "Command exited with code 0.");
      assert.lengthOf(offers, 1, "the released command still wakes the thread when it ends");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("updates a released command's row after its run when continuation is off", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
          withoutContinuation: true,
        });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* run.throughTerminal;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      // The exit fails the row if it is still running, so its next status shows what landed.
      yield* run.runtimeDies;
      const ended = (yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          (event.turnItem.status === "completed" || event.turnItem.status === "failed"),
      )).at(-1);
      assert.equal(ended?.type === "turn_item.updated" && ended.turnItem.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a released command's row once when its agent exits mid-run", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      // A command the run still waits on keeps it open until the exit.
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_build",
        kind: "execute",
        title: "npm run build",
        rawInput: { CommandLine: "npm run build", WaitMsBeforeAsync: 10000 },
        status: "in_progress",
      });
      yield* run.runtimeDies;
      const events = yield* run.throughTerminal;
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");
      const failedRows = events.filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "failed",
      );
      assert.lengthOf(failedRows, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5.11 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn
  // and goes on under the new one. session/cancel would end its running commands and subagents.
  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(
        yield* Deferred.isDone(opened.prompts[0]!.released!),
        "the steered prompt frees the runtime for the steer",
      );
      // The steered prompt has answered end_turn; the turn must outlast the finalize debounce.
      yield* TestClock.adjust("10 seconds");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Switching to opus subagents.");
      const finished = run.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { label: "steers alone preserve the inactivity deadline", providerProgress: false },
    {
      label: "provider progress after a steer extends the inactivity deadline",
      providerProgress: true,
    },
  ])("$label", ({ providerProgress }) =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        { initialToolCalls: [] },
      );
      yield* opened.startTurn(1, false);
      const began = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const running = began.find((event) => event.type === "provider_turn.updated");
      if (running === undefined) throw new Error("Missing provider turn");
      const terminal = yield* opened.throughTerminal.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const steer = (id: string) =>
        opened.session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: "Are you still working?",
            attachments: [],
          },
        });

      yield* TestClock.adjust("13 minutes");
      yield* steer("first-check-in");
      yield* TestClock.adjust("1 minute");
      yield* steer("second-check-in");
      assert.lengthOf(opened.prompts, 3);
      if (providerProgress) {
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still working." },
        });
      }

      yield* TestClock.adjust("59999 millis");
      assert.isUndefined(terminal.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      if (providerProgress) {
        assert.isUndefined(terminal.pollUnsafe());
        yield* TestClock.adjust("14 minutes");
      }
      assert.equal(
        yield* Queue.take(opened.inactivityChecks),
        "retired",
        "the silent turn should retire at its deadline",
      );
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");

      yield* opened.releaseSteer;
      yield* opened.startTurn(2, false);
      const next = (yield* opened.throughTerminal).at(-1);
      assert.equal(next?.type === "turn.terminal" && next.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #45844 coordinator wakes an existing idle swarm worker and waits on the board
  // without launching a new subagent, leaving no open tools or subagents while the worker works.
  it.effect(
    "keeps a silent coordinator turn open while a woken swarm worker makes progress or runs a background command, and retires once that work ends",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-swarm-watchdog-",
        });
        const workerId = "11111111-1111-4000-8000-111111111111";
        const writeFile = (
          conversationId: string,
          kind: string,
          name: string,
          contents: string,
        ) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), contents)));
        };
        const writeMembers = (workerWakeMode: "working" | "mentions") =>
          writeFile(
            "mock-session-1",
            "swarm",
            "members.json",
            JSON.stringify({
              title: "Follow-up swarm",
              members: {
                coordinator: {
                  conversation_id: "mock-session-1",
                  role: "coordinator",
                  wake_mode: "mentions",
                },
                worker: {
                  conversation_id: workerId,
                  role: "worker",
                  desired_state: "RUNNING",
                  phase: "RUNNING",
                  wake_mode: workerWakeMode,
                },
              },
            }),
          );
        const stepLine = (stepIndex: number, content: string) =>
          `${JSON.stringify({ step_index: stepIndex, type: "PLANNER_RESPONSE", status: "DONE", content })}\n`;

        yield* writeMembers("working");
        yield* writeFile(workerId, "logs", "transcript.jsonl", stepLine(0, "Starting work"));

        const opened = yield* openSessionWithRunningCommand(
          {},
          profile,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_post_message",
                kind: "other",
                title: "Post to swarm board",
                status: "completed",
                rawInput: { text: "@worker take the follow-up" },
              },
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_wait",
                kind: "other",
                title: "Wait for swarm board",
                status: "completed",
                rawInput: { since: 3 },
              },
            ],
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const terminal = yield* opened.throughTerminal.pipe(
          Effect.forkScoped({ startImmediately: true }),
        );

        // Worker makes progress before the first 15m inactivity check.
        yield* writeFile(
          workerId,
          "logs",
          "transcript.jsonl",
          stepLine(0, "Starting work") + stepLine(1, "Editing files"),
        );
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        assert.isUndefined(
          terminal.pollUnsafe(),
          "an actively progressing swarm worker must keep the coordinator turn open past 15 minutes",
        );

        // Worker makes more progress before the second 15m check.
        yield* writeFile(
          workerId,
          "logs",
          "transcript.jsonl",
          stepLine(0, "Starting work") +
            stepLine(1, "Editing files") +
            stepLine(2, "Running verification"),
        );
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        assert.isUndefined(
          terminal.pollUnsafe(),
          "continued worker progress must keep rearming the coordinator watchdog",
        );

        // The worker backgrounds a render and parks on mentions: its transcript stops, but
        // retiring the agent would kill the render.
        const taskId = `${workerId}/task-4`;
        const rendering =
          stepLine(0, "Starting work") +
          stepLine(1, "Editing files") +
          stepLine(2, "Running verification") +
          `${JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          })}\n${JSON.stringify({
            step_index: 4,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: "2026-12-06T05:13:40Z",
            content: `Tool is running as a background task with task id: ${taskId}`,
          })}\n${JSON.stringify({
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "swarm_wait", args: { since: 4 } }],
          })}\n`;
        yield* writeFile(workerId, "logs", "transcript.jsonl", rendering);
        yield* writeMembers("mentions");
        for (const _ of [15, 30]) {
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        }
        assert.isUndefined(
          terminal.pollUnsafe(),
          "a parked worker's running background command must keep the agent alive",
        );

        // Once the render ends, the parked roster entry alone holds nothing.
        yield* writeFile(
          workerId,
          "logs",
          "transcript.jsonl",
          `${rendering}${JSON.stringify({
            step_index: 6,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `[Message] timestamp=2026-12-06T06:00:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:`,
          })}\n`,
        );
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "retired");
        const failed = (yield* Fiber.join(terminal)).at(-1);
        assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
        assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");
      }).pipe(Effect.provide(layerSession)),
  );

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.
  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      const { session, providerThread, command, offers, send, startTurn, until, throughTerminal } =
        opened;
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      const followUp = { toolCallId: "call_build", kind: "execute", title: "vp run build" };
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      const continued = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );
      const providerTurnId = continued.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;

      const steer = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer"),
            text: "Skip the build",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(steer),
        `a working wake run must accept a steer: ${String(Exit.isFailure(steer) && steer.cause)}`,
      );
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      const silent = yield* until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "a silent steer prompt must still hit the inactivity timeout",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // agy answers a steered prompt only when the next one arrives, so a steered turn can stay open
  // for hours; a child that reported meanwhile must not keep showing as running.

  // A child idled for its report and then sent a follow-up works again, so the turn waits for it,
  // and its next report replaces the first.
  it.effect("shows an idled detached subagent at work again when a follow-up wakes it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-kids-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      const writeTranscript = (lines: ReadonlyArray<unknown>) => {
        const directory = records("child-1", "logs");
        return fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(directory, "transcript.jsonl"),
                `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
              ),
            ),
          );
      };
      const firstReply = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Found it.",
      };
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");
      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Ask the researcher to check the footnotes too",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      const subagentsUntil = (marker: string) =>
        until((event) => JSON.stringify(event).includes(marker)).pipe(
          Effect.map((events) =>
            events.flatMap((event) => (event.type === "subagent.updated" ? [event.subagent] : [])),
          ),
        );
      // agy marks what it delivered, so the reports raise no pending reply of their own.
      const parentRead = (...names: ReadonlyArray<string>) =>
        write(
          records("mock-session-1", "messages"),
          "read.json",
          Object.fromEntries(names.map((name) => [name, true])),
        );

      yield* writeTranscript([firstReply]);
      yield* write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-11-28T10:00:01.000000Z",
        content: "Found it.",
      });
      yield* parentRead("report");
      yield* send(usage);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Sending the researcher the footnotes." },
      });
      const idled = (yield* subagentsUntil("Sending the researcher the footnotes.")).at(-1);
      assert.equal(idled?.status, "idle");
      assert.equal(idled?.result, "Found it.");

      yield* write(records("child-1", "messages"), "followup.json", {
        sender: "mock-session-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-11-28T10:00:02.000000Z",
        content: "Also check the footnotes",
        sourceMetadata: { tool: { toolCall: { id: "call_followup", name: "send_message" } } },
      });
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_followup",
        kind: "other",
        title: "Run send_message",
        status: "completed",
        rawInput: { Recipient: "child-1", Message: "Also check the footnotes" },
      });
      yield* send(usage);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher is on it." },
      });
      // A reply end leaves the text segment open, so this chunk lands in its coalesced flush.
      yield* TestClock.adjust("50 millis");
      const revived = (yield* subagentsUntil("The researcher is on it.")).at(-1);
      assert.equal(
        revived?.status,
        "running",
        "the follow-up puts the idled subagent back to work",
      );
      assert.isNull(revived?.result ?? null);

      yield* writeTranscript([
        firstReply,
        {
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content:
            "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 priority=MESSAGE_PRIORITY_HIGH content=Also check the footnotes\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "The footnotes check out.",
        },
      ]);
      yield* write(records("child-1", "messages"), "read.json", { followup: true });
      yield* write(records("mock-session-1", "messages"), "report-2.json", {
        sender: "child-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-11-28T10:00:03.000000Z",
        content: "The footnotes check out.",
      });
      yield* parentRead("report", "report-2");
      yield* send(usage);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher checked the footnotes." },
      });
      yield* TestClock.adjust("50 millis");
      const idledAgain = (yield* subagentsUntil("The researcher checked the footnotes.")).at(-1);
      assert.equal(idledAgain?.status, "idle");
      assert.equal(
        idledAgain?.result,
        "The footnotes check out.",
        "the second report replaces the first",
      );

      yield* opened.releaseSteer;
      const terminal = (yield* until((event) => event.type === "turn.terminal")).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  // A child that idled when its turn ended and gets a follow-up in the next turn works under that
  // turn, which waits for its report.
  it.effect("tracks a follow-up sent in a later turn to a detached subagent idled earlier", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-kids-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      // The child reports while turn 1's prompt runs, so turn 1 ends with it idle.
      yield* write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
        timestamp: "2026-11-28T10:00:01.000000Z",
        content: "Found it.",
      });
      const opened = yield* openSessionWithRunningCommand({}, profile);
      const { usage, send, startTurn, until } = opened;
      const subagents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) => (event.type === "subagent.updated" ? [event.subagent] : []));
      yield* startTurn(1, false);
      const firstTurn = yield* until((event) => event.type === "turn.terminal");
      assert.equal(subagents(firstTurn).at(-1)?.status, "idle");

      yield* startTurn(2, false);
      yield* write(records("child-1", "messages"), "followup.json", {
        sender: "mock-session-1",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-11-28T10:00:02.000000Z",
        content: "Also check the footnotes",
        sourceMetadata: { tool: { toolCall: { id: "call_followup", name: "send_message" } } },
      });
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_followup",
        kind: "other",
        title: "Run send_message",
        status: "completed",
        rawInput: { Recipient: "child-1", Message: "Also check the footnotes" },
      });
      yield* send(usage);
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher is on it." },
      });
      // A reply end leaves the text segment open, so this chunk lands in its coalesced flush.
      yield* TestClock.adjust("50 millis");
      const revived = subagents(
        yield* until((event) => JSON.stringify(event).includes("The researcher is on it.")),
      ).at(-1);
      assert.equal(
        revived?.status,
        "running",
        "the follow-up puts the idled subagent back to work",
      );
      assert.equal(
        revived?.runId,
        RunId.make("run-antigravity-wake-2"),
        "it works under the turn that woke it",
      );

      // Turn 2's prompt ends with the child still at work, so the turn stays open for its report.
      yield* opened.releaseSteer;
      yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed",
      );
      yield* write(records("child-1", "messages"), "read.json", { followup: true });
      yield* write(records("mock-session-1", "messages"), "report-2.json", {
        sender: "child-1",
        timestamp: "2026-11-28T10:00:03.000000Z",
        content: "The footnotes check out.",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher checked the footnotes." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const rest = yield* until((event) => event.type === "turn.terminal");
      const terminal = rest.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(
        JSON.stringify(rest),
        "The researcher checked the footnotes.",
        "turn 2 waits for the woken subagent's report",
      );
      assert.equal(subagents(rest).at(-1)?.status, "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "transitions an errored outliving Antigravity subagent to failed, finishes the turn, and allows send_message revival",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-subagent-error-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { typeName: "self", role: "Neon PR #1130 Reviewer" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          id: "launch",
          sender: "mock-session-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T14:57:11.540707Z",
          content: "Review PR #1130",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        yield* writeJson(records("child-1", "messages"), "read.json", { launch: true });
        yield* writeTranscript([
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-12T14:57:11Z",
            content: "Review PR #1130",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-12T14:59:55Z",
            tool_calls: [{ name: "read_file", args: { Path: '"/project/a.ts"' } }],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            created_at: "2026-12-12T15:00:02Z",
            content: "export const ok = true;",
          },
        ]);

        const opened = yield* openSessionWithRunningCommand({}, profile, undefined, {});
        const {
          usage,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
          send,
          startTurn,
          until,
          throughPromptSettled,
        } = opened;
        const subagents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
          events.flatMap((event) => (event.type === "subagent.updated" ? [event.subagent] : []));

        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThreadEvent = promptEvents.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThreadEvent?.type === "app_thread.created"
            ? childThreadEvent.appThread.id
            : undefined;
        assert.isDefined(childThreadId);
        assert.equal(subagents(promptEvents).at(-1)?.status, "running");
        yield* Queue.take(promptSettledWithBackgroundWork);
        // Wait for the follower's initial transcript read to project and finish before advancing TestClock.
        if (
          !promptEvents.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool",
          )
        ) {
          yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "dynamic_tool",
          );
        }
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on reviewer." },
        });
        yield* TestClock.adjust("50 millis");
        yield* until((event) => JSON.stringify(event).includes("Waiting on reviewer."));
        yield* send(usage);

        // agy crashes the child mid-turn: record stays ALIVE, transcript has no ERROR_MESSAGE,
        // and the parent inbox receives agy's high-priority system error notice.
        const errorDetail = "NOT_FOUND (code 404): Requested entity was not found.";
        yield* Queue.clear(scheduledFinalizes);
        yield* writeJson(
          records("mock-session-1", "messages"),
          "1caba80d-8fc3-4114-948f-3f551b1de193.json",
          {
            id: "1caba80d-8fc3-4114-948f-3f551b1de193",
            recipient: "mock-session-1",
            sender: "system",
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-12T15:00:04.325817Z",
            renderDetails: { messageTitle: "Error from Neon PR #1130 Reviewer (self)" },
            content: `The subagent Neon PR #1130 Reviewer (self) with id "child-1" encountered an error and has either stopped or failed to start execution: ${errorDetail}`,
            sourceMetadata: {
              conversationId: "child-1",
              stepIndex: 79,
              rootConversationId: "mock-session-1",
              contentKind: "CONTENT_KIND_CONVERSATION",
            },
          },
        );
        yield* writeJson(records("mock-session-1", "messages"), "read.json", {
          "1caba80d-8fc3-4114-948f-3f551b1de193": true,
        });

        // Transcript follower reconciles the error notice and schedules deferred finalize cleanly.
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const turn1Tail = yield* until((event) => event.type === "turn.terminal");
        const turn1Terminal = turn1Tail.at(-1);
        assert.equal(
          turn1Terminal?.type === "turn.terminal" ? turn1Terminal.status : null,
          "completed",
        );
        const failedSubagent = subagents(turn1Tail).at(-1);
        assert.equal(failedSubagent?.status, "failed");
        assert.equal(failedSubagent?.result, errorDetail);
        const childErrorItem = turn1Tail.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "error",
        );
        assert.isDefined(childErrorItem);
        assert.equal(
          childErrorItem?.type === "turn_item.updated" && childErrorItem.turnItem.type === "error"
            ? childErrorItem.turnItem.failure.message
            : null,
          errorDetail,
        );

        // Turn 2 revives the previously-failed subagent via send_message; once it succeeds,
        // it clears the old error result and settles cleanly to idle with the new reply.
        yield* startTurn(2, false);
        yield* writeJson(records("child-1", "messages"), "retry.json", {
          id: "retry",
          sender: "mock-session-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:01:00.000000Z",
          content: "Retry PR #1130 review",
          sourceMetadata: { tool: { toolCall: { id: "call_retry", name: "send_message" } } },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_retry",
          kind: "other",
          title: "Run send_message",
          status: "completed",
          rawInput: { Recipient: "child-1", Message: "Retry PR #1130 review" },
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Retrying the reviewer." },
        });
        yield* TestClock.adjust("50 millis");
        const revived = subagents(
          yield* until((event) => JSON.stringify(event).includes("Retrying the reviewer.")),
        ).at(-1);
        assert.equal(revived?.status, "running");
        assert.isNull(revived?.result ?? null);
        assert.equal(revived?.runId, RunId.make("run-antigravity-wake-2"));

        yield* opened.releaseSteer;
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed",
        );
        yield* writeTranscript([
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-12T14:57:11Z",
            content: "Review PR #1130",
          },
          {
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-12T15:01:01Z",
            content:
              "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 priority=MESSAGE_PRIORITY_HIGH content=Retry PR #1130 review\n</SYSTEM_MESSAGE>",
          },
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-12T15:01:30Z",
            content: "PR #1130 looks good.",
          },
        ]);
        yield* writeJson(records("child-1", "messages"), "read.json", {
          launch: true,
          retry: true,
        });
        yield* writeJson(records("mock-session-1", "messages"), "report-retry.json", {
          id: "report-retry",
          recipient: "mock-session-1",
          sender: "child-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:01:31.000000Z",
          content: "PR #1130 looks good.",
        });
        yield* writeJson(records("mock-session-1", "messages"), "read.json", {
          "1caba80d-8fc3-4114-948f-3f551b1de193": true,
          "report-retry": true,
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reviewer finished cleanly." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const turn2Terminal = turn2Tail.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" ? turn2Terminal.status : null,
          "completed",
        );
        const settledAfterRetry = subagents(turn2Tail).at(-1);
        assert.equal(settledAfterRetry?.status, "idle");
        assert.equal(settledAfterRetry?.result, "PR #1130 looks good.");

        // Turn 3 sends a follow-up to the now-idle child that immediately fails to start before
        // the next reconcile: idle -> failed must transition and emit a second error item.
        const secondErrorDetail = "RESOURCE_EXHAUSTED (code 429): Individual quota reached.";
        yield* startTurn(3, false);
        yield* writeJson(records("child-1", "messages"), "retry-2.json", {
          id: "retry-2",
          sender: "mock-session-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:02:00.000000Z",
          content: "One more pass",
          sourceMetadata: { tool: { toolCall: { id: "call_retry_2", name: "send_message" } } },
        });
        yield* writeJson(
          records("mock-session-1", "messages"),
          "d7296b50-ceff-4392-bf75-8f49a867fe32.json",
          {
            id: "d7296b50-ceff-4392-bf75-8f49a867fe32",
            recipient: "mock-session-1",
            sender: "system",
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-12T15:02:01.000000Z",
            renderDetails: { messageTitle: "Error from Neon PR #1130 Reviewer (self)" },
            content: `The subagent Neon PR #1130 Reviewer (self) with id "child-1" encountered an error and has either stopped or failed to start execution: ${secondErrorDetail}`,
            sourceMetadata: {
              conversationId: "child-1",
              stepIndex: 5,
              rootConversationId: "mock-session-1",
              contentKind: "CONTENT_KIND_CONVERSATION",
            },
          },
        );
        yield* writeJson(records("mock-session-1", "messages"), "read.json", {
          "1caba80d-8fc3-4114-948f-3f551b1de193": true,
          "report-retry": true,
          "d7296b50-ceff-4392-bf75-8f49a867fe32": true,
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_retry_2",
          kind: "other",
          title: "Run send_message",
          status: "completed",
          rawInput: { Recipient: "child-1", Message: "One more pass" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reviewer hit quota." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn3Tail = yield* until((event) => event.type === "turn.terminal");
        const turn3Terminal = turn3Tail.at(-1);
        assert.equal(
          turn3Terminal?.type === "turn.terminal" ? turn3Terminal.status : null,
          "completed",
        );
        const failedFromIdle = subagents(turn3Tail).at(-1);
        assert.equal(failedFromIdle?.status, "failed");
        assert.equal(failedFromIdle?.result, secondErrorDetail);
        const secondChildError = turn3Tail.find(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "error" &&
            event.turnItem.failure.message === secondErrorDetail,
        );
        assert.isDefined(secondChildError);

        // Turn 4: when the already-failed child immediately fails again with a new error notice,
        // it projects the new error cleanly without getting suppressed by the prior failed status.
        const thirdErrorDetail = "UNAVAILABLE (code 503): Service temporarily unavailable.";
        yield* startTurn(4, false);
        yield* writeJson(
          records("mock-session-1", "messages"),
          "33333333-ceff-4392-bf75-8f49a867fe33.json",
          {
            id: "33333333-ceff-4392-bf75-8f49a867fe33",
            recipient: "mock-session-1",
            sender: "system",
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-12T15:03:01.000000Z",
            renderDetails: { messageTitle: "Error from Neon PR #1130 Reviewer (self)" },
            content: `The subagent Neon PR #1130 Reviewer (self) with id "child-1" encountered an error and has either stopped or failed to start execution: ${thirdErrorDetail}`,
            sourceMetadata: {
              conversationId: "child-1",
              stepIndex: 6,
              rootConversationId: "mock-session-1",
              contentKind: "CONTENT_KIND_CONVERSATION",
            },
          },
        );
        yield* writeJson(records("mock-session-1", "messages"), "read.json", {
          "1caba80d-8fc3-4114-948f-3f551b1de193": true,
          "report-retry": true,
          "d7296b50-ceff-4392-bf75-8f49a867fe32": true,
          "33333333-ceff-4392-bf75-8f49a867fe33": true,
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reviewer hit 503." },
        });
        yield* send(usage);
        // A second usage_update with the unchanged failure notice must not emit duplicate failed updates.
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn4Tail = yield* until((event) => event.type === "turn.terminal");
        const turn4FailedSubagents = subagents(turn4Tail);
        assert.lengthOf(turn4FailedSubagents, 1);
        assert.equal(turn4FailedSubagents[0]?.status, "failed");
        assert.equal(turn4FailedSubagents[0]?.result, thirdErrorDetail);
        assert.lengthOf(
          turn4Tail.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.threadId === childThreadId &&
              event.turnItem.type === "error" &&
              event.turnItem.failure.message === thirdErrorDetail,
          ),
          1,
        );

        // Turn 5: when the failed child is woken AND finishes cleanly before reconciliation,
        // positively-confirmed settledClean transitions it from failed -> idle with the new reply.
        yield* startTurn(5, false);
        yield* writeJson(records("child-1", "messages"), "retry-5.json", {
          id: "retry-5",
          sender: "mock-session-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:04:00.000000Z",
          content: "Final check",
        });
        yield* writeJson(records("child-1", "messages"), "read.json", {
          launch: true,
          retry: true,
          "retry-2": true,
          "retry-5": true,
        });
        yield* writeTranscript([
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: "2026-12-12T14:57:11Z",
            content: "Review PR #1130",
          },
          {
            step_index: 7,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-12T15:04:10Z",
            content: "Recovered after 503.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report-5.json", {
          id: "report-5",
          recipient: "mock-session-1",
          sender: "child-1",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:04:11.000000Z",
          content: "Recovered after 503.",
        });
        yield* writeJson(records("mock-session-1", "messages"), "read.json", {
          "1caba80d-8fc3-4114-948f-3f551b1de193": true,
          "report-retry": true,
          "d7296b50-ceff-4392-bf75-8f49a867fe32": true,
          "33333333-ceff-4392-bf75-8f49a867fe33": true,
          "report-5": true,
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reviewer recovered." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn5Tail = yield* until((event) => event.type === "turn.terminal");
        const recoveredSubagent = subagents(turn5Tail).at(-1);
        assert.equal(recoveredSubagent?.status, "idle");
        assert.equal(recoveredSubagent?.result, "Recovered after 503.");
      }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "steer.updated"
          ? [[event.messageId, event.status, event.atPromptStart ?? false] as const]
          : [],
      );

    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.phase === "final_answer"
          ? [event.turnItem.text]
          : [],
      );

    const completedAssistantTexts = (
      events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
    ) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed"
          ? [event.turnItem.text]
          : [],
      );

    const makeSteerMessage = (id: string, text: string) => ({
      messageId: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    });

    const layerIngest = (() => {
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const git = GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.undefined,
      });
      return Layer.mergeAll(
        database,
        stores,
        eventSink,
        ThreadCommandExecutor.layer,
        git,
        instances,
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              instances,
              stores,
              eventSink,
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
            ).pipe(Layer.provideMerge(git)),
          ),
        ),
      ).pipe(Layer.provideMerge(layerSession));
    })();

    it.effect(
      "orders a mid-reasoning steer after the first final reply in persisted projections",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");
          const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Reasoning about prompt 1." },
          });
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Also check the second case"),
          });
          // Even a short reply starting with "I'll fix" is a real answer when ended by usage_update,
          // and stays final_answer even when the follow-up reply is more than twice its length.
          const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: firstAnswer },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Checking the second case." },
          });
          const secondAnswer =
            "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: secondAnswer },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const afterSteer = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(afterSteer), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);

          // Replay the real adapter stream through ProviderEventIngestor + ProjectionStore.
          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const providerSessionId = ProviderSessionId.make("provider-session-antigravity-wake");
          const instanceId = ProviderInstanceId.make("antigravity-wake-test");
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project-antigravity-wake"),
                  title: "Antigravity wake",
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gemini-test-low" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  branchPullRequest: null,
                  activeOrderKey: null,
                  activeProviderThreadId: providerThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              },
            ],
          });
          const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
            ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: instanceId,
              threadId,
              event,
            });
          for (const event of beforeSteer) yield* ingest(event);
          // Orchestrator persists the steer user_message as completed at submission time.
          const steerItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.userTurnItem({ messageId: steerId }),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: steerId,
            inputIntent: "steer",
            text: "Also check the second case",
            attachments: [],
          };
          yield* ingest({
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("antigravity"),
            turnItem: steerItem,
          });
          for (const event of afterSteer) yield* ingest(event);

          const snapshot = yield* projectionStore.getThreadSnapshot(threadId);
          const items = [...snapshot.projection.turnItems].sort(
            (left, right) => left.ordinal - right.ordinal,
          );
          const firstReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === firstAnswer,
          );
          const persistedSteer = items.find(
            (item) => item.type === "user_message" && item.messageId === steerId,
          );
          const secondReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === secondAnswer,
          );
          assert.isDefined(firstReplyItem);
          assert.isDefined(persistedSteer);
          assert.isDefined(secondReplyItem);
          assert.equal(
            firstReplyItem?.type === "assistant_message" && firstReplyItem.phase,
            "final_answer",
          );
          assert.equal(persistedSteer?.status, "completed");
          assert.isBelow(firstReplyItem!.ordinal, persistedSteer!.ordinal);
          assert.isBelow(persistedSteer!.ordinal, secondReplyItem!.ordinal);
        }).pipe(Effect.provide(layerIngest)),
    );

    // agy keeps the steered prompt open while it waits on a background command, then the
    // wakeup runs a tool before its summary. The answer to the steer must still stay visible.
    it.effect("keeps the answer to a steer final when the wakeup runs a tool before replying", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-wait-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "I'll report when the job finishes." },
        });
        yield* send(usage);
        const beforeSteer = yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Which config does the job read?"),
        });
        const steerAnswer = "It reads config/prod.yaml, falling back to config/default.yaml.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: steerAnswer },
        });
        yield* send(usage);
        // A second steer while the prompt is still open must not mistake the first answer
        // for unfinished work, or its own answer would be taken for a pre-steer reply.
        const secondSteerId = MessageId.make("message-antigravity-wait-steer-2");
        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(secondSteerId, "And which port does it use?"),
        });
        const secondSteerAnswer = "It listens on port 8080.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: secondSteerAnswer },
        });
        yield* send(usage);
        // The background job finishes: the wakeup reads its log before summarizing.
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "The job finished; checking its log." },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_log_tail",
          kind: "execute",
          title: "tail -n 20 job.log",
          status: "completed",
          rawInput: { CommandLine: "tail -n 20 job.log" },
          rawOutput: { output: "done", exit_code: 0 },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The job finished cleanly." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const run = yield* until((event) => event.type === "turn.terminal");

        const finals = finalAssistantTexts([...beforeSteer, ...run]);
        assert.include(finals, steerAnswer);
        assert.include(finals, secondSteerAnswer);
        assert.deepStrictEqual(
          steerEvents(run).filter(([messageId]) => messageId === secondSteerId),
          [],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps a mid-reply steer's answer final when Onicode's transcript watcher releases it and a later wakeup runs a tool first",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-agy-watcher-steer-answer-",
          });
          const transcriptPath = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          yield* fileSystem.makeDirectory(path.dirname(transcriptPath), { recursive: true });
          const lines: Array<string> = [];
          const appendTranscript = (stepIndex: number, type: string) =>
            Effect.gen(function* () {
              lines.push(JSON.stringify({ step_index: stepIndex, type, status: "DONE" }));
              yield* fileSystem.writeFileString(transcriptPath, `${lines.join("\n")}\n`);
            });
          yield* appendTranscript(1, "USER_INPUT");

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-watcher-mid-reply-steer");

          yield* startTurn(1, false);
          yield* appendTranscript(2, "USER_INPUT");
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Starting the background job now." },
          });
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // Steer arrives mid-reply while replyOpen=true, so onSteerQueued defers it.
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Which config does the job read?"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          // Pre-steer reply finishes and the disk watcher confirms the steer was delivered on usage_update.
          yield* appendTranscript(3, "USER_INPUT");
          yield* send(usage);
          const delivered = yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "completed",
          );
          assert.deepEqual(steerEvents(delivered), [[steerId, "completed", true]]);

          const steerAnswer = "It reads config/prod.yaml.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: steerAnswer },
          });
          yield* send(usage);
          // Background wakeup runs a tool before its summary; the steer's answer must remain final.
          yield* send({
            sessionUpdate: "tool_call",
            toolCallId: "call_wakeup_tail",
            kind: "execute",
            title: "tail -n 10 job.log",
            status: "completed",
            rawInput: { CommandLine: "tail -n 10 job.log" },
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The job finished cleanly." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          assert.include(finalAssistantTexts([...delivered, ...run]), steerAnswer);
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("marks a steer read at the next model step when no assistant text preceded it", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-tool-only-steer");
        const tool = (toolCallId: string, status: "in_progress" | "completed") =>
          ({
            sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
            toolCallId,
            kind: "execute",
            title: `run ${toolCallId}`,
            status,
            rawInput: { CommandLine: `run ${toolCallId}` },
          }) as const;

        yield* startTurn(1, false);
        // A tool-only step: agy runs a command without any visible assistant text.
        yield* send(tool("call_step_1", "in_progress"));
        const beforeSteer = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type !== "user_message",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also run the integration suite"),
        });
        yield* send(tool("call_step_1", "completed"));
        yield* send(usage);
        // The next model step acts on the steer, still without assistant text.
        yield* send(tool("call_step_2", "in_progress"));
        yield* send(tool("call_step_2", "completed"));
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the integration suite output." },
        });
        const midTurn = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );

        // agy read the steer at the step boundary; it must not stay pending until turn end,
        // or a turn that then fails (e.g. a usage limit) requeues and replays it.
        assert.deepEqual(
          steerEvents([...beforeSteer, ...midTurn]).filter(([id]) => id === steerId),
          [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ],
        );

        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "marks a steer read on a tool-only next step before turn stop without any thought chunk",
      () =>
        Effect.gen(function* () {
          const cancelled = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onCancel: () => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
              onSteerPrompt: () =>
                Deferred.await(cancelled).pipe(Effect.as({ stopReason: "cancelled" as const })),
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-tool-only-no-thought-steer");
          const tool = (toolCallId: string, status: "in_progress" | "completed") =>
            ({
              sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
              toolCallId,
              kind: "execute",
              title: `run ${toolCallId}`,
              status,
              rawInput: { CommandLine: `run ${toolCallId}` },
            }) as const;

          yield* startTurn(1, false);
          yield* send(tool("call_step_1", "in_progress"));
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type !== "user_message",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Run tests immediately"),
          });
          yield* send(tool("call_step_1", "completed"));
          yield* send(usage);
          // Next model step opens directly with a new tool call (no thought/message chunk).
          yield* send(tool("call_step_2", "in_progress"));
          const onNextTool = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call_step_2",
          );
          assert.deepEqual(
            steerEvents([...beforeSteer, ...onNextTool]).filter(([id]) => id === steerId),
            [
              [steerId, "pending", false],
              [steerId, "completed", true],
            ],
          );

          // Stopping the turn afterward must not leave or re-emit the already-read steer as pending.
          yield* session.interruptTurn({
            providerThread,
            providerTurnId,
          });
          const afterStop = yield* until((event) => event.type === "turn.terminal");
          const terminal = afterStop.at(-1);
          assert.equal(
            terminal?.type === "turn.terminal" ? terminal.status : undefined,
            "interrupted",
          );
          assert.deepEqual(
            steerEvents(afterStop).filter(([id]) => id === steerId),
            [],
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "marks a steer read on a permission request after a tool-only step without promoting interim narration",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              runtimeMode: "approval-required",
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, usage, send, startTurn, until, requestPermission } =
            opened;
          const steerId = MessageId.make("message-antigravity-tool-only-perm-steer");
          const tool = (toolCallId: string, status: "in_progress" | "completed") =>
            ({
              sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
              toolCallId,
              kind: "execute",
              title: `run ${toolCallId}`,
              status,
              rawInput: { CommandLine: `run ${toolCallId}` },
            }) as const;

          yield* startTurn(1, false);
          yield* send(tool("call_step_1", "in_progress"));
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type !== "user_message",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Run deploy check"),
          });
          yield* send(tool("call_step_1", "completed"));
          yield* send(usage);

          const permission = yield* requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "call_step_2_perm",
                kind: "execute",
                title: "deploy check",
                status: "pending",
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
            },
            { requestId: "perm-step-2", method: "session/request_permission" },
          ).pipe(Effect.forkScoped({ startImmediately: true }));
          const onPerm = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "approval_request" &&
              event.turnItem.status === "waiting",
          );
          assert.deepEqual(
            steerEvents([...beforeSteer, ...onPerm]).filter(([id]) => id === steerId),
            [
              [steerId, "pending", false],
              [steerId, "completed", true],
            ],
          );
          const approvalEvent = onPerm.at(-1);
          assert.isTrue(
            approvalEvent?.type === "turn_item.updated" &&
              approvalEvent.turnItem.type === "approval_request",
          );
          if (
            approvalEvent?.type === "turn_item.updated" &&
            approvalEvent.turnItem.type === "approval_request"
          ) {
            const respondFiber = yield* session
              .respondToRuntimeRequest({
                requestId: approvalEvent.turnItem.requestId,
                decision: "accept",
              })
              .pipe(Effect.forkScoped({ startImmediately: true }));
            assert.deepEqual(yield* Fiber.join(permission), {
              outcome: { outcome: "selected", optionId: "allow" },
            });
            yield* opened.acknowledgeOutgoingResponse("perm-step-2");
            yield* Fiber.join(respondFiber);
          }

          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Checking deploy..." },
          });
          yield* send(usage);
          yield* send(tool("call_step_3", "in_progress"));
          yield* send(tool("call_step_3", "completed"));
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Deploy check passed." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(rest), []);
          assert.deepEqual(finalAssistantTexts(rest), []);
          assert.include(completedAssistantTexts(rest), "Deploy check passed.");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps a steer pending across a sibling tool call when a foreground tool finishes without usage_update",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-sibling-tool-steer");
          const tool = (toolCallId: string, status: "in_progress" | "completed") =>
            ({
              sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
              toolCallId,
              kind: "execute",
              title: `run ${toolCallId}`,
              status,
              rawInput: { CommandLine: `run ${toolCallId}` },
            }) as const;

          yield* startTurn(1, false);
          yield* send(tool("call_first", "in_progress"));
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type !== "user_message",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Switch after step"),
          });
          // First tool finishes without usage_update, then a sibling tool starts in the same step.
          yield* send(tool("call_first", "completed"));
          yield* send(tool("call_sibling", "in_progress"));
          const onSibling = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call_sibling",
          );
          assert.deepEqual(
            steerEvents([...beforeSteer, ...onSibling]).filter(([id]) => id === steerId),
            [[steerId, "pending", false]],
          );

          // Once the sibling completes and planner thought starts, the fallback releases the steer.
          yield* send(tool("call_sibling", "completed"));
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Now switching." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(
            steerEvents(rest).filter(([id]) => id === steerId),
            [[steerId, "completed", true]],
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      {
        label: "settles an absorbed steer in place",
        pendingReplyAfterSettle: false,
        keepBackgroundWork: false,
      },
      {
        label: "preserves the boundary across prompt settlement when a reply is still pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: false,
      },
      {
        label:
          "preserves the boundary when background work holds the turn and a steer reply is pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: true,
      },
    ])("$label", ({ pendingReplyAfterSettle, keepBackgroundWork }) =>
      Effect.gen(function* () {
        let pendingReply = pendingReplyAfterSettle;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            ...(keepBackgroundWork ? {} : { initialToolCalls: [] }),
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.sync(() => pendingReply),
          },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-settle-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Keep it brief"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First answer." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;

        if (!pendingReplyAfterSettle) {
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [
            [steerId, "pending", false],
            [steerId, "completed", false],
          ]);
          return;
        }

        // Wait for prompt settlement to hold the turn open on pendingReply / background work.
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        pendingReply = false;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Deferred steer reply." },
        });
        yield* send(usage);
        if (keepBackgroundWork) {
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
        }
        yield* TestClock.adjust("5 seconds");
        const run = yield* until((event) => event.type === "turn.terminal");
        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "First answer.");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-stop-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Stop before reading this"),
          });
          const stop = yield* session
            .interruptTurn({
              providerThread,
              providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* opened.releaseSteer;
          yield* Fiber.join(stop);
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [[steerId, "pending", false]]);
        }).pipe(Effect.provide(layerSession)),
    );

    const startMockLocalRpcServer = (
      handler: (
        method: string,
        body: Record<string, unknown>,
      ) =>
        | { readonly status?: number; readonly body: unknown }
        | Promise<{ readonly status?: number; readonly body: unknown }>,
    ) =>
      Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<{ readonly server: NodeHttp.Server; readonly port: number }>((resolve) => {
              const server = NodeHttp.createServer((request, response) => {
                const chunks: Array<Buffer> = [];
                request.on("data", (chunk: Buffer) => chunks.push(chunk));
                request.on("end", () => {
                  const method = (request.url ?? "").split("/").at(-1) ?? "";
                  const parsed = JSON.parse(
                    Buffer.concat(chunks).toString("utf8") || "{}",
                  ) as Record<string, unknown>;
                  Promise.resolve(handler(method, parsed)).then((reply) => {
                    response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
                    response.end(JSON.stringify(reply.body));
                  });
                });
              });
              server.listen(0, "127.0.0.1", () => {
                const address = server.address();
                resolve({
                  server,
                  port: typeof address === "object" && address !== null ? address.port : 0,
                });
              });
            }),
        ),
        ({ server }) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                server.closeAllConnections?.();
                server.close(() => resolve());
              }),
          ),
      );

    it.effect(
      "confirms a mid-tool steer from native transcript immediately without teleporting on later interim narration",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-transcript-",
          });
          const transcriptDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(transcriptDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(transcriptDir, { recursive: true });
          // Pre-seed prior-turn steps so baselineStepIndex filters out earlier USER_INPUTs.
          yield* fileSystem.writeFileString(
            transcriptPath,
            [
              JSON.stringify({ step_index: 0, type: "USER_INPUT" }),
              JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE" }),
              JSON.stringify({ step_index: 2, type: "RUN_COMMAND" }),
            ].join("\n") + "\n",
          );
          const appendTranscript = (stepIndex: number, type: string) =>
            fileSystem.writeFileString(
              transcriptPath,
              `${JSON.stringify({ step_index: stepIndex, type })}\n`,
              { flag: "a" },
            );

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-native-transcript-steer");

          yield* startTurn(1, false);
          yield* appendTranscript(3, "USER_INPUT");
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Running check command." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "tool_call",
            toolCallId: "call_check",
            kind: "execute",
            title: "run_command",
            status: "in_progress",
            rawInput: { CommandLine: "sleep 10" },
          });
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call_check",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Focus on X"),
          });
          const queued = yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );
          assert.deepEqual(steerEvents(queued), [[steerId, "pending", false]]);

          // Command completes and agy synchronously appends the steer USER_INPUT to transcript.jsonl.
          yield* appendTranscript(4, "USER_INPUT");
          yield* send({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_check",
            kind: "execute",
            title: "run_command",
            status: "completed",
            rawOutput: { exit_code: 0, output: "done" },
          });
          const delivered = yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "completed",
          );
          assert.deepEqual(steerEvents(delivered), [[steerId, "completed", true]]);

          // Later interim narration before a follow-up tool call must NOT become final_answer
          // or re-emit steer.updated.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Checking X now..." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "tool_call",
            toolCallId: "call_read_x",
            kind: "read",
            title: "read_file",
            status: "in_progress",
            rawInput: { Path: "/repo/x.ts" },
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_read_x",
            kind: "read",
            title: "read_file",
            status: "completed",
            rawOutput: { content: "x" },
          });
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Done with X." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(rest), []);
          assert.deepEqual(finalAssistantTexts(rest), []);
          assert.include(completedAssistantTexts(rest), "Done with X.");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "releases a tool-only mid-turn steer after tool completion when no native profile is set",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-tool-only-fallback-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Running command." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "tool_call",
            toolCallId: "call_only_tool",
            kind: "execute",
            title: "run_command",
            status: "in_progress",
            rawInput: { CommandLine: "echo hi" },
          });
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call_only_tool",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Switch task"),
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_only_tool",
            kind: "execute",
            title: "run_command",
            status: "completed",
            rawOutput: { exit_code: 0, output: "hi" },
          });
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Switching now." },
          });
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Switched." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const after = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(after), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "Send now cancels only foreground tool steps via local HTTP and keeps background daemons untouched",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-now-fg-",
          });
          const cancelledCalls: Array<{
            readonly cascadeId: unknown;
            readonly stepIndices: unknown;
          }> = [];
          const { port } = yield* startMockLocalRpcServer((method, body) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_DONE",
                    },
                    {
                      type: "CORTEX_STEP_TYPE_GENERIC",
                      status: "CORTEX_STEP_STATUS_RUNNING",
                      metadata: {
                        toolCall: {
                          id: "call_daemon",
                          name: "run_command",
                          argumentsJson: JSON.stringify({
                            IsDaemon: true,
                            CommandLine: "sleep 60",
                          }),
                        },
                      },
                    },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_DONE",
                    },
                    {
                      type: "CORTEX_STEP_TYPE_GENERIC",
                      status: "CORTEX_STEP_STATUS_RUNNING",
                      metadata: {
                        toolCall: {
                          id: "call_fg",
                          name: "run_command",
                          argumentsJson: JSON.stringify({ CommandLine: "sleep 30" }),
                        },
                      },
                    },
                  ],
                },
              };
            }
            if (method === "CancelCascadeSteps") {
              cancelledCalls.push({
                cascadeId: body.cascadeId,
                stepIndices: body.stepIndices,
              });
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_daemon",
                  kind: "execute",
                  title: "sleep 60",
                  status: "in_progress",
                  rawInput: { IsDaemon: true, CommandLine: "sleep 60" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_fg",
                  kind: "execute",
                  title: "sleep 30",
                  status: "in_progress",
                  rawInput: { CommandLine: "sleep 30" },
                },
              ],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-send-now-fg");

          yield* startTurn(1, false);
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "call_fg",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Skip sleep 30"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });

          assert.deepEqual(cancelledCalls, [{ cascadeId: "mock-session-1", stepIndices: [4] }]);
          assert.equal(opened.cancels(), 0);

          yield* send({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_fg",
            kind: "execute",
            title: "sleep 30",
            status: "failed",
            rawOutput: "Cancelled",
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            toolCallId: "call_daemon",
            kind: "execute",
            title: "sleep 60",
            status: "completed",
            rawOutput: { exit_code: 0, output: "daemon ok" },
          });
          yield* opened.releaseSteer;
          yield* until((event) => event.type === "turn.terminal");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "Send now during PLANNER_RESPONSE deletes only user undelivered steers, cancels without ending the turn, and re-sends",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-now-planner-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const undeliveredDir = path.join(messagesDir, "undelivered");
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(undeliveredDir, { recursive: true });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "child-msg.json"),
            JSON.stringify({ sender: "child-1", timestamp: "2026-12-09T00:00:01Z" }),
          );
          yield* fileSystem.writeFileString(path.join(undeliveredDir, "child-msg"), "");
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "user-msg.json"),
            JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
          );
          yield* fileSystem.writeFileString(path.join(undeliveredDir, "user-msg"), "");

          const deletedIds: Array<string> = [];
          const { port } = yield* startMockLocalRpcServer((method, body) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              deletedIds.push(String(body.messageId));
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const cancelSignal = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onCancel: () => Deferred.succeed(cancelSignal, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt, send }) =>
                Effect.gen(function* () {
                  if (attempt === 1) {
                    yield* Deferred.await(cancelSignal);
                    yield* send({ sessionUpdate: "usage_update", used: 9500, size: 1048576 });
                    return { stopReason: "cancelled" as const };
                  }
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "FIG" },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9700, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-send-now-planner");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Long proof outline..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Never mind! Just say FIG."),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(deletedIds, ["user-msg"]);
          assert.equal(opened.cancels(), 1);
          assert.equal(opened.prompts.length, 3);
          assert.isTrue(
            rest.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "reasoning" &&
                event.turnItem.status === "interrupted",
            ),
          );
          assert.deepEqual(steerEvents(rest), [[steerId, "completed", true]]);
          assert.include(completedAssistantTexts(rest), "FIG");
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("Send now during PLANNER_RESPONSE leaves active background work untouched", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-steer-now-bg-",
        });
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          "mock-session-1",
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "user-msg.json"),
          JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
        );
        yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

        const deletedIds: Array<string> = [];
        const { port } = yield* startMockLocalRpcServer((method, body) => {
          if (method === "GetCascadeTrajectorySteps") {
            return {
              body: {
                steps: [
                  { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                  {
                    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    status: "CORTEX_STEP_STATUS_DONE",
                  },
                  { type: "CORTEX_STEP_TYPE_GENERIC", status: "CORTEX_STEP_STATUS_RUNNING" },
                  {
                    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    status: "CORTEX_STEP_STATUS_GENERATING",
                  },
                ],
              },
            };
          }
          if (method === "DeleteAgentMessage") {
            deletedIds.push(String(body.messageId));
            return { body: {} };
          }
          return { status: 404, body: {} };
        });

        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.27", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            localHttpPort: port,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
          },
        );
        const { session, providerThread, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-send-now-bg-deferred");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking while background task runs..." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Do not kill background"),
        });
        yield* until(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerId &&
            event.status === "pending",
        );

        yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });

        assert.deepEqual(deletedIds, []);
        assert.equal(opened.cancels(), 0);

        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "declines a steer while a permission card is open and retries a wire-raced -32603 rejection",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              runtimeMode: "approval-required",
              onSteerPrompt: ({ attempt, send }) =>
                Effect.gen(function* () {
                  if (attempt === 1) {
                    return yield* new EffectAcpErrors.AcpRequestError({
                      method: "session/prompt",
                      code: -32603,
                      errorMessage:
                        "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                    });
                  }
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Recovered after permission." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9200, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Preparing command." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // Open a pending permission request -> steerTurn declines cleanly without ending the turn.
          const permissionFiber = yield* opened
            .requestPermission(
              {
                sessionId: "mock-session-1",
                toolCall: {
                  toolCallId: "call_perm_1",
                  kind: "execute",
                  title: "rm -rf build",
                  status: "pending",
                },
                options: [
                  { optionId: "allow", name: "Allow", kind: "allow_once" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
              { requestId: "perm-steer-decline", method: "session/request_permission" },
            )
            .pipe(Effect.forkScoped({ startImmediately: true }));
          const approvalEvents = yield* until(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          );
          const approvalId = approvalEvents.flatMap((event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request"
              ? [event.turnItem.requestId]
              : [],
          )[0]!;

          const declined = yield* Effect.exit(
            session.steerTurn({
              threadId: opened.threadId,
              runId: RunId.make("run-antigravity-wake-1"),
              providerThread,
              providerTurnId,
              message: makeSteerMessage("message-declined-perm", "Wait a second"),
            }),
          );
          assert.isTrue(Exit.isFailure(declined));
          assert.equal(
            declined._tag === "Failure" ? declined.cause.reasons[0]?._tag : undefined,
            "Fail",
          );
          const declinedError =
            declined._tag === "Failure" && declined.cause.reasons[0]?._tag === "Fail"
              ? declined.cause.reasons[0].error
              : undefined;
          assert.equal(declinedError?._tag, "ProviderAdapterSteerDeclinedError");

          // Resolve the permission request, then steer where the first wire attempt races -32603.
          const respondFiber = yield* session
            .respondToRuntimeRequest({
              requestId: approvalId,
              decision: "accept",
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Fiber.join(permissionFiber);
          yield* opened.acknowledgeOutgoingResponse("perm-steer-decline");
          yield* Fiber.join(respondFiber);

          const steerId = MessageId.make("message-retry-after-perm");
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Continue cleanly"),
          });
          yield* TestClock.adjust("500 millis");
          const rest = yield* until((event) => event.type === "turn.terminal");
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(completedAssistantTexts(rest), "Recovered after permission.");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "Send now preserves and resends a deleted steer when end_turn lands during DeleteAgentMessage",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-now-mid-delete-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "user-msg.json"),
            JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
          );
          yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

          let resolveMidDeleteEndTurn!: () => void;
          const midDeleteEndTurn = new Promise<void>((resolve) => {
            resolveMidDeleteEndTurn = resolve;
          });
          let resolveMidDeleteSettled!: () => void;
          const midDeleteSettled = new Promise<void>((resolve) => {
            resolveMidDeleteSettled = resolve;
          });
          let midDeleteArmed = false;
          const { port } = yield* startMockLocalRpcServer(async (method) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              // Simulate agy finishing the original prompt with end_turn right after deleting the steer.
              midDeleteArmed = true;
              resolveMidDeleteEndTurn();
              await midDeleteSettled;
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              afterPromptWireSettled: () =>
                Effect.sync(() => {
                  if (midDeleteArmed) resolveMidDeleteSettled();
                }),
              onSteerPrompt: ({ attempt, send }) =>
                Effect.gen(function* () {
                  if (attempt === 1) {
                    yield* Effect.promise(() => midDeleteEndTurn);
                    return { stopReason: "end_turn" as const };
                  }
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Saved from mid-delete end_turn." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9300, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-mid-delete-end-turn");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Almost finished..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Also run check B"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });
          const rest = yield* until((event) => event.type === "turn.terminal");

          // Original prompt already settled on the wire, so session/cancel was skipped and the
          // deleted steer was still resent inside the same turn without being lost.
          assert.equal(opened.cancels(), 0);
          assert.equal(opened.prompts.length, 3);
          assert.deepEqual(steerEvents(rest), [[steerId, "completed", true]]);
          assert.include(completedAssistantTexts(rest), "Saved from mid-delete end_turn.");
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("Send now skips cancel and re-queues only the deleted subset on partial delete", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-steer-now-partial-delete-",
        });
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          "mock-session-1",
          ".system_generated",
          "messages",
        );
        const logsDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          "mock-session-1",
          ".system_generated",
          "logs",
        );
        const transcriptPath = path.join(logsDir, "transcript.jsonl");
        yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
          recursive: true,
        });
        yield* fileSystem.makeDirectory(logsDir, { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "msg-a.json"),
          JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:01Z" }),
        );
        yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "msg-a"), "");
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "msg-b.json"),
          JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
        );
        yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "msg-b"), "");

        const { port } = yield* startMockLocalRpcServer(async (method, body) => {
          if (method === "GetCascadeTrajectorySteps") {
            return {
              body: {
                steps: [
                  { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                  {
                    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    status: "CORTEX_STEP_STATUS_GENERATING",
                  },
                ],
              },
            };
          }
          if (method === "DeleteAgentMessage") {
            // Partial delete: msg-a deleted, msg-b already dequeued by agy (HTTP 500 body).
            if (body.messageId === "msg-a") return { body: {} };
            await NodeFSP.appendFile(
              transcriptPath,
              `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
              "utf8",
            );
            return {
              status: 500,
              body: {
                code: "internal",
                message:
                  "internal: failed to delete agent message: message has already been delivered and cannot be deleted",
              },
            };
          }
          return { status: 404, body: {} };
        });

        const resentPromptTexts: Array<string> = [];
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.27", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            localHttpPort: port,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onSteerPrompt: ({ attempt, prompt, send }) =>
              Effect.gen(function* () {
                if (attempt === 1 || attempt === 2) {
                  return undefined;
                }
                resentPromptTexts.push(
                  prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
                );
                yield* fileSystem
                  .writeFileString(
                    transcriptPath,
                    `${JSON.stringify({ step_index: 3, type: "USER_INPUT" })}\n`,
                    { flag: "a" },
                  )
                  .pipe(Effect.orDie);
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Handled A without duplicating B." },
                });
                yield* send({ sessionUpdate: "usage_update", used: 9400, size: 1048576 });
                return { stopReason: "end_turn" as const };
              }),
          },
        );
        const { session, providerThread, send, startTurn, until } = opened;
        const steerA = MessageId.make("message-antigravity-partial-a");
        const steerB = MessageId.make("message-antigravity-partial-b");

        yield* startTurn(1, false);
        yield* fileSystem.writeFileString(
          transcriptPath,
          `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
        );
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking..." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerA, "Steer A only"),
        });
        yield* session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerB, "Steer B already dequeued"),
        });
        yield* until(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerB &&
            event.status === "pending",
        );

        yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerA });
        yield* opened.releaseSteer;
        const rest = yield* until((event) => event.type === "turn.terminal");

        // Partial delete skips session/cancel so B is not interrupted; only deleted steer A is re-queued.
        assert.equal(opened.cancels(), 0);
        assert.lengthOf(resentPromptTexts, 1);
        assert.include(resentPromptTexts[0]!, "Steer A only");
        assert.notInclude(resentPromptTexts[0]!, "Steer B already dequeued");
        assert.deepEqual(steerEvents(rest), [
          [steerB, "completed", true],
          [steerA, "completed", true],
        ]);
        assert.include(completedAssistantTexts(rest), "Handled A without duplicating B.");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "Send now skips session/cancel and re-queues the deleted steer if background work starts during inbox delete",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-now-late-bg-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "user-msg.json"),
            JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
          );
          yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

          let stepCalls = 0;
          const { port } = yield* startMockLocalRpcServer((method) => {
            if (method === "GetCascadeTrajectorySteps") {
              stepCalls += 1;
              // Initial check sees pure PLANNER_RESPONSE; re-check before cancel sees background work started.
              return {
                body: {
                  steps:
                    stepCalls === 1
                      ? [
                          {
                            type: "CORTEX_STEP_TYPE_USER_INPUT",
                            status: "CORTEX_STEP_STATUS_DONE",
                          },
                          {
                            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                            status: "CORTEX_STEP_STATUS_GENERATING",
                          },
                        ]
                      : [
                          {
                            type: "CORTEX_STEP_TYPE_USER_INPUT",
                            status: "CORTEX_STEP_STATUS_DONE",
                          },
                          {
                            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                            status: "CORTEX_STEP_STATUS_DONE",
                          },
                          {
                            type: "CORTEX_STEP_TYPE_GENERIC",
                            status: "CORTEX_STEP_STATUS_RUNNING",
                          },
                          {
                            type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                            status: "CORTEX_STEP_STATUS_GENERATING",
                          },
                        ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ attempt, send }) =>
                Effect.gen(function* () {
                  if (attempt === 1) {
                    // Stays open while re-queued prompt arrives.
                    return undefined;
                  }
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Re-queued safely with background intact." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9500, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-late-bg-requeue");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Starting..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Do not kill late background"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.equal(opened.cancels(), 0);
          assert.equal(opened.prompts.length, 3);
          assert.deepEqual(steerEvents(rest), [[steerId, "completed", true]]);
          assert.include(completedAssistantTexts(rest), "Re-queued safely with background intact.");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "Send now groups combined steers by shared ordinal across back-to-back Send now clicks and preserves all appContext",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-steer-now-grouped-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          const writeInbox = (id: string, ts: string) =>
            fileSystem
              .writeFileString(
                path.join(messagesDir, `${id}.json`),
                JSON.stringify({ sender: "user", timestamp: ts }),
              )
              .pipe(
                Effect.andThen(
                  fileSystem.writeFileString(path.join(messagesDir, "undelivered", id), ""),
                ),
              );
          const removeInbox = (id: string) =>
            NodeFSP.rm(path.join(messagesDir, "undelivered", id), { force: true }).catch(
              () => undefined,
            );

          yield* writeInbox("msg-a", "2026-12-09T00:00:01Z");
          yield* writeInbox("msg-b", "2026-12-09T00:00:02Z");

          const deletedIds: Array<string> = [];
          const { port } = yield* startMockLocalRpcServer(async (method, body) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              const id = String(body.messageId);
              deletedIds.push(id);
              await removeInbox(id);
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const cancel1 = yield* Deferred.make<void>();
          const cancel2 = yield* Deferred.make<void>();
          let cancelCount = 0;
          const resentPrompts: Array<string> = [];
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onCancel: () =>
                Effect.suspend(() => {
                  cancelCount += 1;
                  return Deferred.succeed(cancelCount === 1 ? cancel1 : cancel2, undefined).pipe(
                    Effect.asVoid,
                  );
                }),
              onSteerPrompt: ({ attempt, prompt, send }) =>
                Effect.gen(function* () {
                  if (attempt === 1 || attempt === 2) {
                    yield* Deferred.await(cancel1);
                    return { stopReason: "cancelled" as const };
                  }
                  if (attempt === 3) {
                    resentPrompts.push(
                      prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
                    );
                    // Combined resend (A+B) lands as one inbox message before second Send now.
                    yield* writeInbox("msg-ab", "2026-12-09T00:00:03Z").pipe(Effect.orDie);
                    yield* Deferred.await(cancel2);
                    return { stopReason: "cancelled" as const };
                  }
                  if (attempt === 4) {
                    yield* Deferred.await(cancel2);
                    return { stopReason: "cancelled" as const };
                  }
                  resentPrompts.push(
                    prompt.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
                  );
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Handled A, B, and C together." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9600, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerA = MessageId.make("message-antigravity-group-a");
          const steerB = MessageId.make("message-antigravity-group-b");
          const steerC = MessageId.make("message-antigravity-group-c");
          const deliveredKeys: Array<string> = [];

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerA, "Steer A"),
            appContext: [{ key: "ctx-a", text: "Context A" }],
            appContextDelivered: Effect.sync(() => {
              deliveredKeys.push("ctx-a");
            }),
          });
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerB, "Steer B"),
            appContext: [{ key: "ctx-b", text: "Context B" }],
            appContextDelivered: Effect.sync(() => {
              deliveredKeys.push("ctx-b");
            }),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerB &&
              event.status === "pending",
          );

          // First Send now combines A+B into one prompt with a single shared ordinal.
          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerA });

          // Queue C (second ordinal group) and trigger a second Send now.
          yield* writeInbox("msg-c", "2026-12-09T00:00:04Z");
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerC, "Steer C"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerC &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerC });
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(deletedIds, ["msg-a", "msg-b", "msg-ab", "msg-c"]);
          assert.equal(opened.cancels(), 2);
          assert.lengthOf(resentPrompts, 2);
          assert.include(resentPrompts[1]!, "Steer A");
          assert.include(resentPrompts[1]!, "Steer B");
          assert.include(resentPrompts[1]!, "Steer C");
          assert.deepEqual(steerEvents(rest), [
            [steerA, "completed", true],
            [steerB, "completed", true],
            [steerC, "completed", true],
          ]);
          assert.deepEqual(deliveredKeys, ["ctx-a", "ctx-b"]);
          assert.include(completedAssistantTexts(rest), "Handled A, B, and C together.");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("Stop racing Send now finalizes interrupted without hanging or resending", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-steer-now-stop-race-",
        });
        const messagesDir = path.join(
          profile,
          "antigravity-acp",
          "brain",
          "mock-session-1",
          ".system_generated",
          "messages",
        );
        yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(messagesDir, "user-msg.json"),
          JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
        );
        yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

        const { port } = yield* startMockLocalRpcServer((method) => {
          if (method === "GetCascadeTrajectorySteps") {
            return {
              body: {
                steps: [
                  { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                  {
                    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    status: "CORTEX_STEP_STATUS_GENERATING",
                  },
                ],
              },
            };
          }
          if (method === "DeleteAgentMessage") {
            return { body: {} };
          }
          return { status: 404, body: {} };
        });

        const cancelSignal = yield* Deferred.make<void>();
        const cancelStarted = yield* Deferred.make<void>();
        const stopCancelStarted = yield* Deferred.make<void>();
        const stopRequested = yield* Deferred.make<void>();
        let cancelCalls = 0;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.27", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            localHttpPort: port,
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onCancel: () =>
              Effect.gen(function* () {
                cancelCalls += 1;
                yield* Deferred.succeed(
                  cancelCalls === 1 ? cancelStarted : stopCancelStarted,
                  undefined,
                );
                yield* Deferred.await(stopRequested);
                yield* Deferred.succeed(cancelSignal, undefined);
              }),
            onSteerPrompt: ({ attempt }) =>
              Effect.gen(function* () {
                if (attempt === 1) {
                  yield* Deferred.await(cancelSignal);
                  return { stopReason: "cancelled" as const };
                }
                return { stopReason: "end_turn" as const };
              }),
          },
        );
        const { session, providerThread, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-stop-race");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking..." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Steer interrupted by Stop"),
        });
        yield* until(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerId &&
            event.status === "pending",
        );

        const sendNowFiber = yield* session.sendSteerNow!({
          providerThread,
          providerTurnId,
          messageId: steerId,
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(cancelStarted);
        const stopFiber = yield* session
          .interruptTurn({
            providerThread,
            providerTurnId,
          })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(stopCancelStarted);
        yield* Deferred.succeed(stopRequested, undefined);
        yield* Fiber.join(sendNowFiber);
        yield* Fiber.join(stopFiber);
        const rest = yield* until((event) => event.type === "turn.terminal");

        assert.equal(opened.prompts.length, 2);
        assert.include(
          opened.prompts[0]!.prompt.map((block) => (block.type === "text" ? block.text : "")).join(
            "\n",
          ),
          "chart the throughput",
        );
        assert.include(
          opened.prompts[1]!.prompt.map((block) => (block.type === "text" ? block.text : "")).join(
            "\n",
          ),
          "Steer interrupted by Stop",
        );
        const terminal = rest.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "exhausting -32603 waiting retries reverts the steer to pending without failing an active turn",
      () =>
        Effect.gen(function* () {
          const finishFirstPrompt = yield* Deferred.make<void>();
          let steerAttempts = 0;
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              afterInitialToolCalls: Deferred.await(finishFirstPrompt),
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: () =>
                Effect.suspend(() => {
                  steerAttempts += 1;
                  return Effect.fail(
                    new EffectAcpErrors.AcpRequestError({
                      method: "session/prompt",
                      code: -32603,
                      errorMessage:
                        "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                    }),
                  );
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-exhausted-32603");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working on main prompt..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Steer while blocked"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          // Advance TestClock past all 120 retries (250ms each).
          for (let i = 0; i < 125; i += 1) {
            yield* TestClock.adjust("250 millis");
          }
          assert.equal(steerAttempts, 121);

          // Complete the original prompt after retries exhausted: turn succeeds cleanly.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Healthy turn finished." },
          });
          yield* send({ sessionUpdate: "usage_update", used: 9100, size: 1048576 });
          yield* Deferred.succeed(finishFirstPrompt, undefined);
          const rest = yield* until((event) => event.type === "turn.terminal");

          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(completedAssistantTexts(rest), "Healthy turn finished.");
          assert.isFalse(
            steerEvents(rest).some(([id, status]) => id === steerId && status === "completed"),
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps an uncertain-delete steer pending across heuristic release and settlement when delivery tracking is unavailable",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-uncertain-delete-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "user-msg.json"),
            JSON.stringify({ sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
          );
          yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

          const { port } = yield* startMockLocalRpcServer((method) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              // Simulate an ambiguous 500 transport/backend error after the delete request left.
              return { status: 500, body: { code: "internal", message: "internal timeout" } };
            }
            return { status: 404, body: {} };
          });

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-uncertain-delete");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Uncertain delete steer"),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          // Send now hits an ambiguous delete failure; no transcript/SQLite delivery evidence exists.
          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });

          // Heuristic usage_update + planner output + turn completion must NOT mark it completed.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prior reply." },
          });
          yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Follow-up chunk without transcript." },
          });
          yield* send({ sessionUpdate: "usage_update", used: 9200, size: 1048576 });
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.isFalse(
            steerEvents(rest).some(([id, status]) => id === steerId && status === "completed"),
          );
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps delivery ordinals accurate when steer B overtakes steer A across repeated -32603 rejections",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-retry-order-",
          });
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });

          let aAttempts = 0;
          const aAttempt1Rejected = yield* Deferred.make<void>();
          const aAttempt2Rejected = yield* Deferred.make<void>();
          const aRetry2Started = yield* Deferred.make<void>();
          const aRetry3Started = yield* Deferred.make<void>();
          const bAccepted = yield* Deferred.make<void>();
          const finishTurn = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              initialToolCalls: [],
              afterInitialToolCalls: Deferred.await(finishTurn),
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ prompt, send }) =>
                Effect.gen(function* () {
                  const text = prompt
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join("\n");
                  if (text.includes("Steer A")) {
                    aAttempts += 1;
                    if (aAttempts === 1) {
                      yield* Deferred.succeed(aAttempt1Rejected, undefined);
                      return yield* new EffectAcpErrors.AcpRequestError({
                        method: "session/prompt",
                        code: -32603,
                        errorMessage:
                          "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                      });
                    }
                    if (aAttempts === 2) {
                      // A dispatches retry #2, B sneaks in and is accepted, then A gets -32603 again.
                      yield* Deferred.succeed(aRetry2Started, undefined);
                      yield* Deferred.await(bAccepted);
                      yield* Deferred.succeed(aAttempt2Rejected, undefined);
                      return yield* new EffectAcpErrors.AcpRequestError({
                        method: "session/prompt",
                        code: -32603,
                        errorMessage:
                          "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                      });
                    }
                    // Attempt #3 succeeds AFTER B (2nd USER_INPUT).
                    yield* Deferred.succeed(aRetry3Started, undefined);
                    yield* fileSystem
                      .writeFileString(
                        transcriptPath,
                        `${JSON.stringify({ step_index: 3, type: "USER_INPUT" })}\n`,
                        { flag: "a" },
                      )
                      .pipe(Effect.orDie);
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Handled B then A." },
                    });
                    yield* send({ sessionUpdate: "usage_update", used: 9300, size: 1048576 });
                    yield* Deferred.succeed(finishTurn, undefined);
                    return { stopReason: "end_turn" as const };
                  }
                  // Steer B is accepted by agy ahead of A's 3rd attempt (1st USER_INPUT).
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* Deferred.succeed(bAccepted, undefined);
                  yield* Deferred.await(finishTurn);
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerA = MessageId.make("message-antigravity-retry-order-a");
          const steerB = MessageId.make("message-antigravity-retry-order-b");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // A hits -32603 #1 and enters backoff.
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerA, "Steer A"),
          });
          yield* Deferred.await(aAttempt1Rejected);
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerA &&
              event.status === "pending",
          );

          // Queue B while A is in backoff; B waits until A dispatches retry #2.
          const steerBFiber = yield* session
            .steerTurn({
              threadId: opened.threadId,
              runId: RunId.make("run-antigravity-wake-1"),
              providerThread,
              providerTurnId,
              message: makeSteerMessage(steerB, "Steer B"),
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));

          yield* TestClock.adjust("250 millis");
          if (!(yield* Deferred.isDone(aRetry2Started))) {
            yield* TestClock.adjust("250 millis");
          }
          yield* Deferred.await(aRetry2Started);
          yield* Fiber.join(steerBFiber);
          yield* Deferred.await(bAccepted);
          yield* Deferred.await(aAttempt2Rejected);
          // A receives -32603 #2, compacts its ordinal out so B shifts to ordinal 1, then retries #3.
          yield* TestClock.adjust("250 millis");
          if (!(yield* Deferred.isDone(aRetry3Started))) {
            yield* TestClock.adjust("250 millis");
          }
          yield* Deferred.await(aRetry3Started);
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.equal(aAttempts, 3);
          assert.deepEqual(
            steerEvents(rest).filter(([, status]) => status === "completed"),
            [
              [steerB, "completed", true],
              [steerA, "completed", true],
            ],
          );
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "stops deleting after an ambiguous failure and reconciles native message identity so only the deleted steer stays pending",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-uncertain-identity-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          const writeInbox = (id: string, ts: string) =>
            fileSystem
              .writeFileString(
                path.join(messagesDir, `${id}.json`),
                JSON.stringify({ id, sender: "user", timestamp: ts }),
              )
              .pipe(
                Effect.andThen(
                  fileSystem.writeFileString(path.join(messagesDir, "undelivered", id), ""),
                ),
              );
          yield* writeInbox("msg-a", "2026-12-09T00:00:01Z");
          yield* writeInbox("msg-b", "2026-12-09T00:00:02Z");
          yield* writeInbox("msg-c", "2026-12-09T00:00:03Z");

          const deleteCalls: Array<string> = [];
          const { port } = yield* startMockLocalRpcServer(async (method, body) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              const id = String(body.messageId);
              deleteCalls.push(id);
              if (id === "msg-a") {
                await NodeFSP.rm(path.join(messagesDir, "undelivered", id), { force: true });
                await NodeFSP.rm(path.join(messagesDir, `${id}.json`), { force: true });
                return { body: {} };
              }
              // Ambiguous 500 after agy actually deleted msg-b; msg-c must not be attempted.
              await NodeFSP.rm(path.join(messagesDir, "undelivered", id), { force: true });
              await NodeFSP.rm(path.join(messagesDir, `${id}.json`), { force: true });
              return { status: 500, body: { code: "internal", message: "timeout" } };
            }
            return { status: 404, body: {} };
          });

          const resentA = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ attempt, send }) =>
                Effect.gen(function* () {
                  if (attempt <= 3) return undefined;
                  // Resent A arrives after msg-c; agy reads msg-c (USER_INPUT #1) then resent A (USER_INPUT #2).
                  yield* Deferred.succeed(resentA, undefined);
                  yield* fileSystem
                    .remove(path.join(messagesDir, "undelivered", "msg-c"), { force: true })
                    .pipe(Effect.ignore);
                  yield* fileSystem
                    .writeFileString(
                      path.join(messagesDir, "read.json"),
                      JSON.stringify({ "msg-c": true }),
                    )
                    .pipe(Effect.orDie);
                  yield* fileSystem
                    .writeFileString(
                      transcriptPath,
                      `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n${JSON.stringify({ step_index: 3, type: "USER_INPUT" })}\n`,
                      { flag: "a" },
                    )
                    .pipe(Effect.orDie);
                  yield* send({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Handled C and resent A." },
                  });
                  yield* send({ sessionUpdate: "usage_update", used: 9300, size: 1048576 });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerA = MessageId.make("message-antigravity-uncertain-a");
          const steerB = MessageId.make("message-antigravity-uncertain-b");
          const steerC = MessageId.make("message-antigravity-uncertain-c");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          for (const [id, text] of [
            [steerA, "Steer A"],
            [steerB, "Steer B"],
            [steerC, "Steer C"],
          ] as const) {
            yield* session.steerTurn({
              threadId: opened.threadId,
              runId: RunId.make("run-antigravity-wake-1"),
              providerThread,
              providerTurnId,
              message: makeSteerMessage(id, text),
            });
            yield* until(
              (event) =>
                event.type === "steer.updated" &&
                event.messageId === id &&
                event.status === "pending",
            );
          }

          // msg-a deletes, msg-b fails ambiguously -> batch stops immediately without trying msg-c.
          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerA });
          assert.deepEqual(deleteCalls, ["msg-a", "msg-b"]);
          yield* Deferred.await(resentA);
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          // Native identity proves msg-b was deleted -> C and resent A confirm completed, ONLY B stays pending.
          const completedIds = steerEvents(rest)
            .filter(([, status]) => status === "completed")
            .map(([id]) => id);
          assert.include(completedIds, steerC);
          assert.include(completedIds, steerA);
          assert.notInclude(completedIds, steerB);
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps an unread steer pending if the delivery watcher loses access at settlement after observing a count",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-watcher-lost-",
          });
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });

          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-watcher-lost");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          const deliveredKeys: Array<string> = [];
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Unread steer"),
            appContext: [{ key: "ctx-unread", text: "Unread steer context" }],
            appContextDelivered: Effect.sync(() => {
              deliveredKeys.push("ctx-unread");
            }),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          // Watcher observes deliveredCount = 0 during the turn.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Initial reply." },
          });
          yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });

          // Transcript becomes unavailable; neither a post-boundary chunk nor settlement may confirm the steer.
          yield* fileSystem.remove(transcriptPath, { force: true });
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Follow-up after transcript vanished." },
          });
          yield* opened.releaseSteer;
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.isFalse(
            steerEvents(rest).some(([id, status]) => id === steerId && status === "completed"),
          );
          assert.deepEqual(deliveredKeys, []);
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "does not commit removed steer appContext on the original prompt's late end_turn if the replacement fails",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-removed-appctx-",
          });
          const messagesDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "messages",
          );
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(path.join(messagesDir, "undelivered"), {
            recursive: true,
          });
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(messagesDir, "user-msg.json"),
            JSON.stringify({ id: "user-msg", sender: "user", timestamp: "2026-12-09T00:00:02Z" }),
          );
          yield* fileSystem.writeFileString(path.join(messagesDir, "undelivered", "user-msg"), "");

          const { port } = yield* startMockLocalRpcServer(async (method, body) => {
            if (method === "GetCascadeTrajectorySteps") {
              return {
                body: {
                  steps: [
                    { type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE" },
                    {
                      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                      status: "CORTEX_STEP_STATUS_GENERATING",
                    },
                  ],
                },
              };
            }
            if (method === "DeleteAgentMessage") {
              const id = String(body.messageId);
              await NodeFSP.rm(path.join(messagesDir, "undelivered", id), { force: true });
              await NodeFSP.rm(path.join(messagesDir, `${id}.json`), { force: true });
              return { body: {} };
            }
            return { status: 404, body: {} };
          });

          const cancelSignal = yield* Deferred.make<void>();
          const deliveredKeys: Array<string> = [];
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              localHttpPort: port,
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onCancel: () => Deferred.succeed(cancelSignal, undefined).pipe(Effect.asVoid),
              onSteerPrompt: ({ attempt }) =>
                Effect.gen(function* () {
                  if (attempt === 1) {
                    // Original prompt answers with end_turn after Send now removed its steer.
                    yield* Deferred.await(cancelSignal);
                    return { stopReason: "end_turn" as const };
                  }
                  // Replacement prompt fails before delivering the carried appContext.
                  return yield* new EffectAcpErrors.AcpTransportError({
                    method: "session/prompt",
                    detail: "replacement failed",
                    cause: null,
                  });
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-removed-appctx");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Carry context"),
            appContext: [{ key: "ctx-removed", text: "Removed steer context" }],
            appContextDelivered: Effect.sync(() => {
              deliveredKeys.push("ctx-removed");
            }),
          });
          yield* until(
            (event) =>
              event.type === "steer.updated" &&
              event.messageId === steerId &&
              event.status === "pending",
          );

          yield* session.sendSteerNow!({ providerThread, providerTurnId, messageId: steerId });
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(deliveredKeys, []);
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("aborts a queued steer waiting on an earlier retry gate when Stop overtakes it", () =>
      Effect.gen(function* () {
        const aRejected = yield* Deferred.make<void>();
        const finishFirstPrompt = yield* Deferred.make<void>();
        const dispatchedPrompts: Array<string> = [];
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.27", holdsFirstPrompt: true },
          {
            initialToolCalls: [],
            afterInitialToolCalls: Deferred.await(finishFirstPrompt),
            skipInitialReply: true,
            skipInitialUsage: true,
            onCancel: () => Deferred.succeed(finishFirstPrompt, undefined).pipe(Effect.asVoid),
            onSteerPrompt: ({ prompt }) =>
              Effect.gen(function* () {
                const text = prompt
                  .map((block) => (block.type === "text" ? block.text : ""))
                  .join("\n");
                dispatchedPrompts.push(text);
                yield* Deferred.succeed(aRejected, undefined);
                return yield* new EffectAcpErrors.AcpRequestError({
                  method: "session/prompt",
                  code: -32603,
                  errorMessage:
                    "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                });
              }),
          },
        );
        const { session, providerThread, send, startTurn, until } = opened;
        const steerA = MessageId.make("message-antigravity-stop-retry-a");
        const steerB = MessageId.make("message-antigravity-stop-retry-b");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Working..." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerA, "Steer A"),
        });
        yield* Deferred.await(aRejected);

        const steerBFiber = yield* session
          .steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerB, "Steer B"),
          })
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;

        // Stop interrupts the turn while B is still waiting behind A's retry gate.
        yield* session.interruptTurn({ providerThread, providerTurnId });
        yield* TestClock.adjust("250 millis");
        const bExit = yield* Fiber.join(steerBFiber);
        const rest = yield* until((event) => event.type === "turn.terminal");

        assert.isTrue(Exit.isFailure(bExit));
        assert.isFalse(dispatchedPrompts.some((text) => text.includes("Steer B")));
        const terminal = rest.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "keeps ordinals aligned when steer A's retry succeeds ahead of steer B and only A is delivered",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const profile = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "oni-antigravity-retry-a-first-",
          });
          const logsDir = path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            "logs",
          );
          const transcriptPath = path.join(logsDir, "transcript.jsonl");
          yield* fileSystem.makeDirectory(logsDir, { recursive: true });

          let aAttempts = 0;
          const aAttempt1Rejected = yield* Deferred.make<void>();
          const aRetryAccepted = yield* Deferred.make<void>();
          const bDispatched = yield* Deferred.make<void>();
          const finishTurn = yield* Deferred.make<void>();
          const dispatchOrder: Array<string> = [];
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.27", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              initialToolCalls: [],
              afterInitialToolCalls: Deferred.await(finishTurn),
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ prompt, send }) =>
                Effect.gen(function* () {
                  const text = prompt
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join("\n");
                  if (text.includes("Steer A")) {
                    aAttempts += 1;
                    if (aAttempts === 1) {
                      yield* Deferred.succeed(aAttempt1Rejected, undefined);
                      return yield* new EffectAcpErrors.AcpRequestError({
                        method: "session/prompt",
                        code: -32603,
                        errorMessage:
                          "the running prompt is waiting for a permission or question answer; answer it or send session/cancel",
                      });
                    }
                    dispatchOrder.push("A");
                    yield* Deferred.succeed(aRetryAccepted, undefined);
                    // Only A is read by the model (1 USER_INPUT total); B remains unread.
                    yield* Deferred.await(bDispatched);
                    yield* fileSystem
                      .writeFileString(
                        transcriptPath,
                        `${JSON.stringify({ step_index: 2, type: "USER_INPUT" })}\n`,
                        { flag: "a" },
                      )
                      .pipe(Effect.orDie);
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Handled A only." },
                    });
                    yield* send({ sessionUpdate: "usage_update", used: 9300, size: 1048576 });
                    yield* Deferred.succeed(finishTurn, undefined);
                    return { stopReason: "end_turn" as const };
                  }
                  dispatchOrder.push("B");
                  yield* Deferred.succeed(bDispatched, undefined);
                  yield* Deferred.await(finishTurn);
                  return { stopReason: "end_turn" as const };
                }),
            },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerA = MessageId.make("message-antigravity-retry-first-a");
          const steerB = MessageId.make("message-antigravity-retry-first-b");

          yield* startTurn(1, false);
          yield* fileSystem.writeFileString(
            transcriptPath,
            `${JSON.stringify({ step_index: 0, type: "USER_INPUT" })}\n`,
          );
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working..." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // A gets -32603, compacts its ordinal to 0, and installs its retry gate.
          yield* session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerA, "Steer A"),
          });
          yield* Deferred.await(aAttempt1Rejected);

          // B queues during A's backoff and waits behind A's retry gate without taking ordinal 1.
          const steerBFiber = yield* session
            .steerTurn({
              threadId: opened.threadId,
              runId: RunId.make("run-antigravity-wake-1"),
              providerThread,
              providerTurnId,
              message: makeSteerMessage(steerB, "Steer B"),
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* Effect.yieldNow;

          // A retries first (ordinal 1), then B dispatches second (ordinal 2).
          yield* TestClock.adjust("250 millis");
          if (!(yield* Deferred.isDone(aRetryAccepted))) {
            yield* TestClock.adjust("250 millis");
          }
          yield* Deferred.await(aRetryAccepted);
          yield* Fiber.join(steerBFiber);
          const rest = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(dispatchOrder, ["A", "B"]);
          assert.deepEqual(
            steerEvents(rest).filter(([, status]) => status === "completed"),
            [[steerA, "completed", true]],
          );
          const terminal = rest.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        }).pipe(Effect.provide(layerSession)),
    );
  });

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-kids-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const report = write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        );
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher found it." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
      }
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.equal(
        JSON.stringify(run).includes("The researcher found it."),
        !duringPrompt,
        "the reply about the report is part of the run",
      );
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-subagent-live-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Codebase Researcher" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Read README.md",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        // While running, the child has written thinking, a completed read_file, an edit_file, and a running command.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
        ]);

        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, profile);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;

        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        assert.isDefined(childThread);
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Give the live transcript follower a poll tick while the subagent is still running.
        yield* TestClock.adjust("1 second");

        // Now the child completes its command, writes its final assistant reply, and reports back to parent.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
          {
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "All tests passed.",
          },
          {
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Updated README.md and verified all tests pass.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher finished." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const tailEvents = yield* until((event) => event.type === "turn.terminal");
        const allEvents = [...promptEvents, ...tailEvents];

        const childItemsById = new Map<
          string,
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
        >();
        for (const event of allEvents) {
          if (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) {
            childItemsById.set(String(event.turnItem.id), event.turnItem);
          }
        }
        const childItems = [...childItemsById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((item) => item.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        const reasoning = childItems[1];
        assert.equal(
          reasoning?.type === "reasoning" ? reasoning.text : null,
          "Checking README.md and applying the fix.",
        );
        const readItem = childItems[2];
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.toolName : null, "Read");
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.output : null, "1: old line");
        const fileChange = childItems[3];
        assert.equal(
          fileChange?.type === "file_change" ? fileChange.fileName : null,
          "/project/README.md",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "+new",
        );
        const command = childItems[4];
        assert.equal(command?.type === "command_execution" ? command.input : null, "pnpm test");
        assert.equal(
          command?.type === "command_execution" ? command.output : null,
          "All tests passed.",
        );
        assert.equal(command?.status, "completed");
        const assistant = childItems[5];
        assert.equal(
          assistant?.type === "assistant_message" ? assistant.text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSubagent = allEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.result : null,
          "Updated README.md and verified all tests pass.",
        );
        // The child's transcript names its model while it still runs.
        assert.isTrue(
          allEvents.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.status === "running" &&
              event.subagent.model === "gemini-4-neon-high",
          ),
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.model : null,
          "gemini-4-neon-high",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-subagent-trailing-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Rich Format Tester" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Format a markdown summary",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        const preReplySteps = [
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "Format a markdown summary",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Message sent." },
        ];
        yield* writeTranscript(preReplySteps);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });

        const { startTurn, until, throughPromptSettled, session, providerThread } =
          yield* openSessionWithRunningCommand({}, profile);
        const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Child became Idle as soon as report.json landed, before its closing PLANNER_RESPONSE flushed.
        const idleSubagent = promptEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          idleSubagent?.type === "subagent.updated" ? idleSubagent.subagent.status : null,
          "idle",
        );
        // The run reads this probe once the root ends; it must already hold the drain at Idle.
        assert.isTrue(yield* runKeepsIngesting);

        // Closing reply lands in transcript.jsonl after Idle.
        yield* writeTranscript([
          ...preReplySteps,
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          },
        ]);
        yield* TestClock.adjust("2 seconds");
        const trailingEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        const assistantItem = trailingEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistantItem?.type === "turn_item.updated" &&
            assistantItem.turnItem.type === "assistant_message"
            ? assistantItem.turnItem.text
            : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        // The drain ends with a subagent event, so the run re-checks and stops ingesting.
        let pending = true;
        for (let attempt = 0; attempt < 2 && pending; attempt += 1) {
          yield* until((event) => event.type === "subagent.updated");
          pending = yield* runKeepsIngesting;
        }
        assert.isFalse(pending);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reactivates a parked swarm worker in a later turn, streams new transcript items without duplication, and settles back to idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-swarm-reactivate-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm reactivation",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Fix bug 1",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Fix bug 1",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Fix bug 1" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("working");

        const { usage, send, startTurn, until, throughPromptSettled, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Fix bug 1" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        const turn1Prompt = yield* throughPromptSettled;
        const childThread = turn1Prompt.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Worker posts a board message (persisting its id in coordinator inbox) and parks.
        yield* writeJson(records("mock-session-1", "messages"), "board-1.json", {
          sender: "worker-1",
          content: "[swarm] new board message #1",
        });
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 1 summary." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Tail = yield* until((event) => event.type === "turn.terminal");
        const turn1LastSubagent = [...turn1Prompt, ...turn1Tail].findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          turn1LastSubagent?.type === "subagent.updated" ? turn1LastSubagent.subagent.status : null,
          "idle",
        );

        // Turn 2 wakes the existing parked worker via post_message; write Round 2 entries
        // before reactivation so the restarted follower reads them deterministically on first poll.
        yield* startTurn(2, false);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 verified.",
          },
        ]);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author please run round 2" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author for round 2." },
        });
        const reactivatedEvents = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author for round 2."),
        );
        const reactivated = reactivatedEvents.findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );

        const isRound2Reply = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Round 2 verified.";
        const liveRound2Events = reactivatedEvents.some(isRound2Reply)
          ? []
          : yield* until(isRound2Reply);
        // Round 1 assistant message must NOT be re-emitted during Turn 2.
        const round1ReEmitted = [...reactivatedEvents, ...liveRound2Events].filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        );
        assert.lengthOf(round1ReEmitted, 0);

        // An in-flight sibling `swarm add` (not yet written to members.json) must survive a
        // mid-turn coordination tool call without idling and still receive its childSessionId.
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_swarm_helper",
          kind: "other",
          title: "Run swarm",
          status: "in_progress",
          rawInput: { action: "add", name: "helper", brief: "Assist round 2" },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_midturn",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "Status update while @helper spawns" },
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_swarm_helper",
          status: "completed",
          rawOutput: { conversation_id: "worker-2", name: "helper" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Helper spawned." },
        });
        const helperEvents = yield* until((event) =>
          JSON.stringify(event).includes("Helper spawned."),
        );
        const helperUpdates = helperEvents.flatMap((event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_helper"
            ? [event.subagent]
            : [],
        );
        assert.isAbove(
          helperUpdates.length,
          0,
          "expected subagent.updated events for the sibling swarm add",
        );
        assert.isFalse(
          helperUpdates.some((subagent) => subagent.status === "idle"),
          "an in-flight swarm add must not idle before its launch tool call completes",
        );
        assert.isString(
          helperUpdates.at(-1)?.providerThreadId,
          "completed sibling swarm add must still bind its childSessionId",
        );

        // Worker parks again and Turn 2 completes; worker must settle back to idle with Round 2 result.
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 2 summary." },
        });
        yield* send(usage);
        yield* releaseSteer;
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const finalSubagent = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.result : null,
          "Round 2 verified.",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-swarm-post-settle-park-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm post-settle park",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Initial task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Initial task",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Initial task" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const {
          usage,
          send,
          startTurn,
          until,
          releaseSteer,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Initial task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
        });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(scheduledFinalizes);
        yield* Queue.clear(promptSettledWithBackgroundWork);

        // Turn 2 reactivates the worker, whose restarted follower projects its Round 2 reply.
        yield* startTurn(2, false);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 done after prompt settlement.",
          },
        ]);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue after settle" },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 2 done after prompt settlement.",
        );
        // Root updates share the follower's callback permit, so this echo means the follower
        // finished its file reads and is waiting on the test clock before the clock moves.
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author after settle." },
        });
        yield* until((event) => JSON.stringify(event).includes("Waiting on @author after settle."));
        yield* send(usage);
        yield* releaseSteer;
        yield* Queue.take(promptSettledWithBackgroundWork);

        // The worker parks without any further root usage_update or tool call.
        yield* writeMembers("mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const idleUpdate = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.status : null,
          "idle",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.result : null,
          "Round 2 done after prompt settlement.",
        );
        const terminal = turn2Tail.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "holds turn finalization while reactivation waits on a trailing transcript drain and reactivates cleanly",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-swarm-finalize-race-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm finalize race",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Round 1 task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Round 1 task",
                }),
              },
            },
          },
        });
        // No PLANNER_RESPONSE yet so parking starts a trailing transcript drain.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        ]);
        yield* writeMembers("working");

        const trailingTranscriptGate = {
          armed: yield* Ref.make(false),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          reconcileChecked: yield* Deferred.make<void>(),
        };

        const {
          events,
          usage,
          send,
          startTurn,
          until,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Round 1 task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
          trailingTranscriptGate,
        });

        // Turn 1 settles while the worker is still running, keeping the turn open.
        yield* startTurn(1, false);
        yield* Queue.take(promptSettledWithBackgroundWork);
        yield* Queue.clear(scheduledFinalizes);

        // Park the worker: trailing transcript drain starts and deferred finalize arms.
        yield* writeMembers("mentions");
        yield* send(usage);
        yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "idle",
        );
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Pause the first trailing transcript poll while it holds transcriptDrainPermit.
        yield* Ref.set(trailingTranscriptGate.armed, true);
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(trailingTranscriptGate.reached);

        // Start reactivation; it blocks in stopSubagentTranscriptFollower waiting on the permit.
        yield* writeMembers("working");
        const reconcileFiber = yield* send(usage).pipe(Effect.forkScoped);
        yield* Deferred.await(trailingTranscriptGate.reconcileChecked);
        yield* Effect.yieldNow;

        // Deferred finalization claims the turn under runtimeCallbackPermit, so firing the timer
        // while reactivation waits on the trailing drain queues behind reactivation instead of
        // finalizing Turn 1 out from under it.
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;

        // Release the trailing drain and let the blocked reconciliation and queued timer settle.
        yield* Deferred.succeed(trailingTranscriptGate.release, undefined);
        yield* Fiber.join(reconcileFiber);
        yield* Effect.yieldNow;

        const postReactivationEvents = Array.from(yield* Queue.takeAll(events));
        assert.isFalse(
          postReactivationEvents.some((event) => event.type === "turn.terminal"),
          "deferred finalize must not finalize Turn 1 while reactivation is in progress",
        );
        const reactivatedInTurn1 = postReactivationEvents.find(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        assert.isDefined(
          reactivatedInTurn1,
          "reconcileOutlivingSubagents must reactivate the worker under Turn 1 once the drain releases",
        );
        assert.equal(
          reactivatedInTurn1?.type === "subagent.updated"
            ? reactivatedInTurn1.subagent.runId
            : null,
          RunId.make("run-antigravity-wake-1"),
        );

        // Once the reactivated worker parks again, Turn 1 finalizes cleanly and Turn 2 can reactivate it.
        yield* writeMembers("mentions");
        yield* send(usage);
        yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "idle",
        );
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");

        yield* writeMembers("working");
        yield* startTurn(2, false);
        const turn2Reactivated = yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        const reactivated = turn2Reactivated.at(-1);
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    // session/cancel ends the agent's commands, so only Stop may send it.
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const started = yield* opened.throughPromptSettled;
        const turn = started.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") {
          yield* opened.runtimeDies;
        } else {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "restarts an outdated runtime on the next user turn once pending wake work finishes",
    () =>
      Effect.gen(function* () {
        let outdatedRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
        const {
          command,
          usage,
          offers,
          send,
          startTurn,
          throughTerminal,
          spawnedRuntimes,
          releaseSteer,
        } = yield* openSessionWithRunningCommand(
          { IsDaemon: true, WaitMsBeforeAsync: 500 },
          undefined,
          undefined,
          {
            isRuntimeOutdated: (runtime) => Effect.succeed(runtime === outdatedRuntime),
          },
        );
        yield* startTurn(1, false);
        yield* throughTerminal;
        outdatedRuntime = spawnedRuntimes[0]?.runtime;
        assert.isDefined(outdatedRuntime);

        // A finished daemon queues a wake and continuation run; the live process must stay alive for it.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        assert.lengthOf(offers, 1);
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(2, true);
        assert.lengthOf(spawnedRuntimes, 1);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Finished daemon report." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        yield* throughTerminal;

        // Once no wake or background work remains, the next user turn resumes on a fresh runtime.
        yield* releaseSteer;
        yield* startTurn(3, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 2);
        assert.equal(spawnedRuntimes[1]?.resumeSessionId, "mock-session-1");

        // The fresh runtime is no longer outdated, so later turns keep reusing it.
        yield* startTurn(4, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 2);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "moves to a re-issued credential on an idle runtime, a wake turn included, and at once when expired",
    () =>
      Effect.gen(function* () {
        const rotation = yield* Ref.make<McpProviderSessions.CredentialRotationState>("none");
        const busy = yield* Ref.make(false);
        const { startTurn, throughTerminal, spawnedRuntimes, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            initialToolCalls: [],
            credentialRotation: { state: () => Ref.get(rotation), busy: () => Ref.get(busy) },
          });
        yield* releaseSteer;
        yield* startTurn(1, false);
        yield* throughTerminal;

        yield* Ref.set(rotation, "rotate");
        yield* Ref.set(busy, true);
        yield* startTurn(2, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 1);

        yield* Ref.set(busy, false);
        yield* startTurn(3, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 2);
        assert.equal(spawnedRuntimes[1]?.resumeSessionId, "mock-session-1");

        yield* startTurn(4, "server");
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 3);

        yield* Ref.set(rotation, "expired");
        yield* Ref.set(busy, true);
        yield* startTurn(5, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 4);

        yield* Ref.set(rotation, "none");
        yield* startTurn(6, false);
        yield* throughTerminal;
        assert.lengthOf(spawnedRuntimes, 4);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("leaves a runtime whose released command still runs alone, until expired", () =>
    Effect.gen(function* () {
      const rotation = yield* Ref.make<McpProviderSessions.CredentialRotationState>("none");
      const { session, providerThread, startTurn, spawnedRuntimes, releaseSteer, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
          credentialRotation: { state: () => Ref.get(rotation), busy: () => Effect.succeed(false) },
        });
      yield* releaseSteer;
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* run.throughTerminal;

      // A restart would end the command the agent let run, so the rotation waits.
      yield* Ref.set(rotation, "rotate");
      yield* startTurn(2, false);
      yield* run.throughTerminal;
      assert.lengthOf(spawnedRuntimes, 1);

      // The old credential is already revoked, so the command could not reach Onicode anyway.
      yield* Ref.set(rotation, "expired");
      yield* startTurn(3, false);
      yield* run.throughTerminal;
      assert.lengthOf(spawnedRuntimes, 2);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("completes a settled run when its agent exits before the run finalizes", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        undefined,
        {},
      );
      yield* opened.startTurn(1, false);
      yield* opened.throughPromptSettled;
      yield* opened.send({
        sessionUpdate: "tool_call_update",
        ...opened.command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      // The usage update ends the agent's reply to the command.
      yield* opened.send(opened.usage);
      assert.equal((yield* Queue.takeAll(opened.scheduledFinalizes)).at(-1), "3000 millis");
      // Nothing was left to wait on, so the exit inside the finalize debounce fails nothing.
      yield* opened.runtimeDies;
      const terminal = (yield* opened.throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 executed model", () => {
  // agy names the model that answered on each PLANNER_RESPONSE step of its native transcript;
  // delegate_task's executedModel reads it from the completed provider turn.
  it.effect("records the model agy's transcript reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-agy-model-" });
      const logs = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "logs",
      );
      yield* fileSystem.makeDirectory(logs, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(logs, "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high",
            content: "Onicode READY",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        { profileDirectory: profile, initialToolCalls: [] },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      const completed = run.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed?.type === "provider_turn.updated" && completed.providerTurn.model,
        "gemini-test-high",
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read Onicode served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches Onicode, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // Onicode completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 runtime mode ceiling", () => {
  const modesSetFor = (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const modesSet: Array<string> = [];
      const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              setMode: (modeId) =>
                Effect.sync(() => {
                  modesSet.push(modeId);
                }).pipe(Effect.andThen(runtime.setMode(modeId))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-ceiling");
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-ceiling"),
        modelSelection: {
          instanceId,
          model: "gemini-test-low",
          options: [{ id: "_oni/session-mode", value: pickedMode }],
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...modes,
          interactionMode: "default",
          cwd: process.cwd(),
        }),
      });
      return modesSet;
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("accept-edits", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      // A narrower mode is still the user's to pick.
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "accept-edits",
        "default",
      ]);
    }),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-plan-exit-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.tap((made) =>
              Effect.sync(() => {
                runtime = made;
              }),
            ),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-plan-exit");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "plan",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-plan-exit"),
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const supervisedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy: supervisedPolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      yield* Stream.fromQueue(events).pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal((yield* runtime!.getModeState)?.currentModeId, "default");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

// regression: #39917 a runtime that replaced a dead agent loaded the session, lost the model list,
// and every later send failed on the rejected model.
describe("AntigravityAdapterV2 runtime restart", () => {
  const threadAfterAgentExit = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const activations: Array<"load" | "resume"> = [];
      let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
      const instanceId = ProviderInstanceId.make("antigravity-restart-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          terminate = input.onTermination;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1", ...env },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              // A runtime spawned for an existing session activates it via start() with resumeMethod: "resume".
              start: () =>
                Effect.sync(() => {
                  if (input.resumeSessionId !== undefined) activations.push("resume");
                }).pipe(Effect.andThen(runtime.start())),
              loadSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("load")).pipe(
                  Effect.andThen(runtime.loadSession(sessionId, options)),
                ),
              resumeSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("resume")).pipe(
                  Effect.andThen(runtime.resumeSession(sessionId, options)),
                ),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-restart");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-restart"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const send = (ordinal: number) =>
        Effect.gen(function* () {
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const terminal = yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          return Option.map(terminal, (event) => event.status);
        });
      assert.deepEqual(yield* send(1), Option.some("completed"));
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      return { send, activations };
    });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ ONICODE_ACP_LOAD_OMITS_CONFIG_OPTIONS: "1" });
      assert.deepEqual(yield* thread.send(2), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({
        ONICODE_ACP_RESUMES_OMITTING_CONFIG_OPTIONS: "1",
      });
      const rejected = yield* Effect.flip(thread.send(2));
      assert.instanceOf(rejected, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.deepEqual(yield* thread.send(3), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session system prompt", () => {
  it.effect.each(["1.5.1"])(
    "carries PR linking once per turn on %s, which does not advertise a system prompt append",
    (agentVersion) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-antigravity-log-" });
        const requestLog = path.join(logs, "requests.ndjson");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("antigravity-system-prompt-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  ONICODE_ACP_ANTIGRAVITY: "1",
                  ONICODE_ACP_AGENT_VERSION: agentVersion,
                  ONICODE_ACP_REQUEST_LOG_PATH: requestLog,
                  ONICODE_ACP_HANG_PROMPT_FOREVER: "1",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request)),
                  ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-sp-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-system-prompt");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-system-prompt"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-antigravity-system-prompt"),
              title: "Antigravity system prompt",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-antigravity-system-prompt"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-antigravity-system-prompt"),
            rootNodeId: NodeId.make("node-antigravity-system-prompt"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message-antigravity-system-prompt"),
              text: "open a PR",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionNew = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { _meta?: unknown } })
          .find((request) => request.method === "session/new");
        const append = JSON.stringify(sessionNew?.params?._meta ?? null);
        // Identity stays per turn either way.
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.notInclude(append, "systemPrompt");
        assert.include(sent, "<pull_request_linking>");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 extra roots and context window", () => {
  it.effect(
    "allows fs/read_text_file inside runtimePolicy.workspace.extraRoots and blocks escapes",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("antigravity-extra-roots-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleReadTextFile: (handler) =>
                  Effect.sync(() => {
                    readTextFile = handler;
                  }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-root-" });
        const extraRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-extra-" });
        const secondExtraRoot = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-ag-extra2-",
        });
        const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-outside-" });
        const extraFile = path.join(extraRoot, "notes.txt");
        const secondExtraFile = path.join(secondExtraRoot, "added.txt");
        const outsideFile = path.join(outside, "secret.txt");
        yield* fileSystem.writeFileString(extraFile, "from extra root");
        yield* fileSystem.writeFileString(secondExtraFile, "from second extra root");
        yield* fileSystem.writeFileString(outsideFile, "secret");

        const threadId = ThreadId.make("thread-antigravity-extra-roots");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
          workspace: { folders: [], extraRoots: [extraRoot] },
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-extra-roots"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        if (readTextFile === undefined) {
          return yield* Effect.die("Antigravity sessions must serve client file reads");
        }
        const context = { requestId: "test-extra-read", method: "fs/read_text_file" };
        const extraRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: extraFile },
          context,
        );
        assert.equal(extraRead.content, "from extra root");

        const outsideRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: outsideFile },
          context,
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(outsideRead));

        const escapingLink = path.join(extraRoot, "escape.txt");
        yield* fileSystem.symlink(outsideFile, escapingLink);
        const linkedRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: escapingLink },
          context,
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(linkedRead));

        // Updating workspace extraRoots on a later turn takes effect without restarting the runtime.
        const updatedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
          workspace: { folders: [], extraRoots: [secondExtraRoot] },
        });
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy: updatedPolicy,
            modelSelection,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        const addedRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: secondExtraFile },
          context,
        );
        assert.equal(addedRead.content, "from second extra root");
        const removedRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: extraFile },
          context,
        ).pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(removedRead));
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reports model context windows observed from usage_update.size", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-context-window-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-ctx-" });
      const threadId = ThreadId.make("thread-antigravity-context-window");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-context-window"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const sessionId = providerThread.nativeThreadRef?.nativeId ?? "mock-session-1";
      assert.isUndefined(session.getModelContextWindow?.(modelSelection));
      if (sessionUpdate === undefined) {
        return yield* Effect.die("Antigravity sessions must install a session update handler");
      }

      yield* sessionUpdate({
        sessionId,
        update: { sessionUpdate: "usage_update", used: 9000, size: 1_048_576 },
      });
      assert.equal(session.getModelContextWindow?.(modelSelection), 1_048_576);
      assert.equal(
        session.getModelContextWindow?.({ instanceId, model: ANTIGRAVITY_DEFAULT_MODEL }),
        1_048_576,
      );
      assert.isUndefined(
        session.getModelContextWindow?.({
          instanceId: ProviderInstanceId.make("other-antigravity"),
          model: "gemini-test-low",
        }),
      );
      assert.isUndefined(
        session.getModelContextWindow?.({ instanceId, model: "gemini-test-high" }),
      );

      yield* sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "config_option_update",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-test-high",
              options: [
                { value: "gemini-test-low", name: "Gemini Test Low" },
                { value: "gemini-test-high", name: "Gemini Test High" },
              ],
            },
          ],
        },
      });
      yield* sessionUpdate({
        sessionId,
        update: { sessionUpdate: "usage_update", used: 4000, size: 200_000 },
      });
      assert.equal(
        session.getModelContextWindow?.({ instanceId, model: "gemini-test-high" }),
        200_000,
      );
      assert.equal(session.getModelContextWindow?.(modelSelection), 1_048_576);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "applies live model and thought_level switches mid-turn and on steer, and records providerTurn.model",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let spawnCount = 0;
        let currentModel = "gemini-test-low";
        let currentThoughtLevel = "low";
        const buildConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "gemini-test-low", name: "Gemini Test Low" },
              { value: "gemini-test-high", name: "Gemini Test High" },
            ],
          },
          {
            id: "thought_level",
            name: "Thought Level",
            category: "thought_level",
            type: "select",
            currentValue: currentThoughtLevel,
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ];
        const modelWrites: Array<string> = [];
        const optionWrites: Array<{ readonly id: string; readonly value: string | boolean }> = [];
        const prompt1Started = yield* Deferred.make<void>();
        const releasePrompt1 = yield* Deferred.make<void>();
        const prompt2Started = yield* Deferred.make<void>();
        const releasePrompt2 = yield* Deferred.make<void>();
        let promptCallCount = 0;
        const instanceId = ProviderInstanceId.make("antigravity-live-model-switch-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  ONICODE_ACP_ANTIGRAVITY: "1",
                  ONICODE_ACP_AGENT_VERSION: "1.5.11",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => {
                spawnCount += 1;
                return {
                  ...runtime,
                  getConfigOptions: Effect.sync(buildConfigOptions),
                  setModel: (model) =>
                    Effect.sync(() => {
                      currentModel = model;
                      modelWrites.push(model);
                    }),
                  setConfigOption: (configId, value) =>
                    Effect.sync(() => {
                      if (configId === "model" && typeof value === "string") {
                        currentModel = value;
                      } else if (configId === "thought_level" && typeof value === "string") {
                        currentThoughtLevel = value;
                      }
                      optionWrites.push({ id: configId, value });
                      return { configOptions: buildConfigOptions() };
                    }),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      promptCallCount += 1;
                      const call = promptCallCount;
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      if (call === 1) {
                        yield* Deferred.succeed(prompt1Started, undefined);
                        yield* Deferred.await(releasePrompt1);
                        return { stopReason: "end_turn" as const };
                      }
                      yield* Deferred.succeed(prompt2Started, undefined);
                      yield* Deferred.await(releasePrompt2);
                      return { stopReason: "end_turn" as const };
                    }),
                };
              }),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-ag-live-" });
        const threadId = ThreadId.make("thread-antigravity-live-model");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const initialSelection = {
          instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
          options: [{ id: "thought_level", value: "low" }],
        } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-live-model"),
          modelSelection: initialSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection: initialSelection,
          runtimePolicy,
        });

        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection: initialSelection,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(prompt1Started);

        const runningTurnEvent = yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        );
        if (
          runningTurnEvent._tag !== "Some" ||
          runningTurnEvent.value.type !== "provider_turn.updated"
        ) {
          return yield* Effect.die("expected running provider_turn.updated event");
        }
        assert.equal(runningTurnEvent.value.providerTurn.model, "gemini-test-low");

        // Mid-turn live switch applies model and thought_level without restarting.
        assert.isDefined(session.applyModelSelection);
        yield* session.applyModelSelection!({
          providerThread,
          modelSelection: {
            instanceId,
            model: "gemini-test-high",
            options: [{ id: "thought_level", value: "high" }],
          },
        });
        assert.deepEqual(modelWrites, ["gemini-test-high"]);
        assert.deepEqual(optionWrites.at(-1), { id: "thought_level", value: "high" });
        assert.equal(spawnCount, 1);

        // Steering with a different modelSelection applies before dispatching the steer prompt.
        yield* session.steerTurn({
          threadId,
          runId: RunId.make("run-antigravity-live-1"),
          providerThread,
          providerTurnId: runningTurnEvent.value.providerTurn.id,
          modelSelection: {
            instanceId,
            model: "gemini-test-low",
            options: [{ id: "thought_level", value: "low" }],
          },
          message: {
            messageId: MessageId.make("message-antigravity-live-steer"),
            text: "Switch back to low",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        yield* Deferred.succeed(releasePrompt1, undefined);
        yield* Deferred.await(prompt2Started);
        assert.deepEqual(modelWrites, ["gemini-test-high", "gemini-test-low"]);
        assert.deepEqual(optionWrites.at(-1), { id: "thought_level", value: "low" });
        assert.equal(spawnCount, 1);

        yield* Deferred.succeed(releasePrompt2, undefined);
        const terminalEvents = Array.from(
          yield* Stream.fromQueue(events).pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const completedTurn = terminalEvents.findLast(
          (event) =>
            event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
        );
        assert.equal(
          completedTurn?.type === "provider_turn.updated" ? completedTurn.providerTurn.model : null,
          "gemini-test-low",
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-update-steps-test");
      const threadId = ThreadId.make("thread-antigravity-update-steps");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy 1.5.15/1.5.16 report the checklist only as tool calls, never as ACP `plan`.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    [
                      { title: "Create a.txt", status: "in_progress" },
                      { title: "Create b.txt", status: "pending" },
                    ],
                    [
                      { title: "Create a.txt", status: "done" },
                      { title: "Create b.txt", status: "in_progress" },
                    ],
                  ];
                  for (const [index, steps] of calls.entries()) {
                    const toolCallId = `update-steps-${index + 1}`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Run update_steps",
                      kind: "other",
                      status: "in_progress",
                      rawInput: { steps },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-update-steps"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-update-steps"),
          title: "Antigravity update_steps",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-update-steps"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-update-steps"),
        rootNodeId: NodeId.make("node-antigravity-update-steps"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-update-steps"),
          text: "create a.txt and b.txt",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      const toolRows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem.toolName]
          : [],
      );
      assert.deepEqual(toolRows, []);
      const plans = events.flatMap((event) =>
        event.type === "plan.updated" && event.plan.kind === "todo_list"
          ? [event.plan.steps.map((step) => [step.text, step.status])]
          : [],
      );
      assert.deepEqual(plans.at(-1), [
        ["Create a.txt", "completed"],
        ["Create b.txt", "running"],
      ]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 command exits", () => {
  it.effect("records a completed run_command with a nonzero exit code as failed", () =>
    Effect.gen(function* () {
      const shell = {
        toolCallId: "call_nonzero_cmd",
        kind: "execute",
        title: "Running vp test",
        rawInput: { CommandLine: "vp test" },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...shell, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...shell,
              status: "completed",
              rawOutput: { output: "1 test failed", exit_code: 1 },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));

      const lastNode = events.findLast(
        (event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.equal(lastNode?.type === "node.updated" ? lastNode.node.status : undefined, "failed");

      const lastItem = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.isTrue(lastItem?.type === "turn_item.updated");
      const item = lastItem?.type === "turn_item.updated" ? lastItem.turnItem : undefined;
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : undefined, 1);

      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 permission denial turn abort recovery", () => {
  it.effect(
    "resumes immediately when a policy-denied read_file makes agy abort with end_turn, even if a pre-denial parallel tool completes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("antigravity-perm-abort-policy");
        const threadId = ThreadId.make("thread-antigravity-perm-abort-policy");
        const otherThreadId = ThreadId.make("thread-antigravity-perm-abort-other");
        const otherSpills = codeModeThreadDirs(host.paths.stateDir, otherThreadId).spills;
        yield* fileSystem.makeDirectory(otherSpills, { recursive: true });
        const otherSpillFile = path.join(otherSpills, "0001-exec-abc12345.txt");
        yield* fileSystem.writeFileString(otherSpillFile, "secret from another thread");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        const promptTexts: Array<string> = [];
        const permissionOutcomes: Array<EffectAcpSchema.RequestPermissionResponse> = [];
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: (payload) =>
                  Effect.gen(function* () {
                    const text = payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n");
                    promptTexts.push(text);
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate === undefined
                        ? Effect.die("the adapter must handle session updates")
                        : sessionUpdate(
                            normalizeAntigravitySessionUpdate({
                              sessionId: "mock-session-1",
                              update,
                            }),
                          );
                    if (promptTexts.length === 1) {
                      // A parallel call already announced before the denied read_file.
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_parallel_ok",
                        kind: "other",
                        title: "Parallel call",
                        status: "in_progress",
                      });
                      yield* send({
                        sessionUpdate: "tool_call",
                        toolCallId: "call_denied_read",
                        kind: "read",
                        title: `Read ${otherSpillFile}`,
                        status: "pending",
                        locations: [{ path: otherSpillFile }],
                        rawInput: { Path: otherSpillFile },
                      });
                      const decision = yield* requestPermission!(
                        {
                          sessionId: "mock-session-1",
                          toolCall: {
                            toolCallId: "call_denied_read",
                            kind: "read",
                            title: `Read ${otherSpillFile}`,
                            locations: [{ path: otherSpillFile }],
                            rawInput: { Path: otherSpillFile },
                          },
                          options: [
                            { optionId: "allow", name: "Allow", kind: "allow_once" },
                            { optionId: "reject", name: "Deny", kind: "reject_once" },
                          ],
                        },
                        { requestId: "perm-denied-read", method: "session/request_permission" },
                      );
                      permissionOutcomes.push(decision);
                      // Pre-denial parallel tool completes right after denial; agy still aborts.
                      yield* send({
                        sessionUpdate: "tool_call_update",
                        toolCallId: "call_parallel_ok",
                        status: "completed",
                      });
                      yield* send({
                        sessionUpdate: "tool_call_update",
                        toolCallId: "call_denied_read",
                        status: "failed",
                        rawOutput: `permission check failed for read_file "${otherSpillFile}": user denied permission`,
                      });
                      return { stopReason: "end_turn" as const };
                    }
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Continued without the denied file." },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-perm-policy"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        const events = Array.from(
          yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );

        assert.deepEqual(permissionOutcomes, [
          { outcome: { outcome: "selected", optionId: "reject" } },
        ]);
        assert.lengthOf(promptTexts, 2, "denied turn abort must automatically resume");
        assert.include(promptTexts[1]!, "permission policy");
        const terminal = events.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text.includes("Continued without the denied file."),
          ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "fails visibly with PERMISSION_DENIED_TURN_ABORT after exhausting permission-denial resumes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const host = yield* ProviderHost.ProviderHost;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const instanceId = ProviderInstanceId.make("antigravity-perm-abort-exhausted");
        const threadId = ThreadId.make("thread-antigravity-perm-abort-exhausted");
        const otherSpills = codeModeThreadDirs(
          host.paths.stateDir,
          ThreadId.make("thread-antigravity-perm-abort-other-2"),
        ).spills;
        yield* fileSystem.makeDirectory(otherSpills, { recursive: true });
        const otherSpillFile = path.join(otherSpills, "0001-exec-def67890.txt");
        yield* fileSystem.writeFileString(otherSpillFile, "secret");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let promptCount = 0;
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    promptCount += 1;
                    yield* requestPermission!(
                      {
                        sessionId: "mock-session-1",
                        toolCall: {
                          toolCallId: `call_denied_${promptCount}`,
                          kind: "read",
                          title: `Read ${otherSpillFile}`,
                          locations: [{ path: otherSpillFile }],
                          rawInput: { Path: otherSpillFile },
                        },
                        options: [
                          { optionId: "allow", name: "Allow", kind: "allow_once" },
                          { optionId: "reject", name: "Deny", kind: "reject_once" },
                        ],
                      },
                      {
                        requestId: `perm-denied-${promptCount}`,
                        method: "session/request_permission",
                      },
                    );
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-perm-exhaust"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        const events = Array.from(
          yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );

        assert.equal(promptCount, 3, "initial prompt + 2 automatic resumes");
        const terminal = events.at(-1);
        if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
          return assert.fail("expected turn to fail instead of completing silently");
        }
        assert.equal(terminal.failure?.class, "permission_error");
        assert.equal(terminal.failure?.code, "PERMISSION_DENIED_TURN_ABORT");
        assert.equal(terminal.threadDisposition, "reusable");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "resumes after user Deny on approval card, does not resume after Cancel, and does not double-resume when agent already replies",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
        let stepIdx = 0;
        const appendNativeStep = (stepType: number, status: number, payload: string) => {
          const db = new NodeSqlite.DatabaseSync(path.join(conversationsDir, "mock-session-1.db"));
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)").run(
              stepIdx++,
              stepType,
              status,
              Buffer.from(payload),
            );
          } finally {
            db.close();
          }
        };
        const instanceId = ProviderInstanceId.make("antigravity-perm-abort-user");
        const threadId = ThreadId.make("thread-antigravity-perm-abort-user");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let outgoingResponse: ((requestId: string) => Effect.Effect<void>) | undefined;
        let mode:
          | "abort-on-deny"
          | "reply-after-deny"
          | "cancel"
          | "cancel-status-6"
          | "cancel-with-buffered-thought" = "abort-on-deny";
        const promptTexts: Array<string> = [];
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          profileDirectory,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
              onOutgoingResponse: (requestId) =>
                input.onOutgoingResponse?.(requestId) ?? Effect.void,
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.tap(() =>
                Effect.sync(() => {
                  outgoingResponse = input.onOutgoingResponse;
                }),
              ),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: (payload) =>
                  Effect.gen(function* () {
                    const text = payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n");
                    promptTexts.push(text);
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate!(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update,
                        }),
                      );
                    const isResume = text.includes("The user denied");
                    if (!isResume) {
                      const requestId = `perm-cmd-${promptTexts.length}`;
                      appendNativeStep(15, 3, "calling run_command");
                      const decision = yield* requestPermission!(
                        {
                          sessionId: "mock-session-1",
                          toolCall: {
                            toolCallId: `call_cmd_${promptTexts.length}`,
                            kind: "execute",
                            title: "Run rm -rf /tmp/x",
                            rawInput: { CommandLine: "rm -rf /tmp/x" },
                          },
                          options: [
                            { optionId: "allow", name: "Allow", kind: "allow_once" },
                            { optionId: "reject", name: "Deny", kind: "reject_once" },
                          ],
                        },
                        {
                          requestId,
                          method: "session/request_permission",
                        },
                      );
                      if (outgoingResponse !== undefined) {
                        yield* outgoingResponse(requestId);
                      }
                      if (decision.outcome.outcome === "cancelled") {
                        if (mode === "cancel-with-buffered-thought") {
                          yield* send({
                            sessionUpdate: "agent_thought_chunk",
                            content: { type: "text", text: "buffered reasoning before abort" },
                          });
                        }
                        if (mode === "cancel-status-6") {
                          appendNativeStep(132, 6, "cancelled by user");
                        } else {
                          appendNativeStep(
                            132,
                            7,
                            'permission check failed for run_command "rm -rf /tmp/x": user denied permission',
                          );
                        }
                        return { stopReason: "end_turn" as const };
                      }
                      appendNativeStep(
                        132,
                        7,
                        'permission check failed for run_command "rm -rf /tmp/x": user denied permission',
                      );
                      if (mode === "reply-after-deny") {
                        appendNativeStep(15, 3, "Agent replied directly after deny.");
                        yield* send({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Agent replied directly after deny." },
                        });
                      }
                      return { stopReason: "end_turn" as const };
                    }
                    appendNativeStep(15, 3, "Understood, skipping that command.");
                    yield* send({
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Understood, skipping that command." },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-perm-user"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const takeUntilTerminal = (decision: "decline" | "cancel") =>
          Effect.gen(function* () {
            const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              seen.push(event);
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting"
              ) {
                yield* session
                  .respondToRuntimeRequest({
                    requestId: event.turnItem.requestId,
                    decision,
                  })
                  .pipe(Effect.forkScoped({ startImmediately: true }));
              }
              if (event.type === "turn.terminal") return seen;
            }
          });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const runOne = (ordinal: number, decision: "decline" | "cancel") =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                modelSelection,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
              }),
            );
            return yield* takeUntilTerminal(decision);
          });

        // 1) User clicks Deny and agy aborts with end_turn -> resumes with user-denial prompt.
        mode = "abort-on-deny";
        const turn1 = yield* runOne(1, "decline");
        const terminal1 = turn1.at(-1);
        assert.equal(
          terminal1?.type === "turn.terminal" ? terminal1.status : undefined,
          "completed",
        );
        assert.lengthOf(promptTexts, 2);
        assert.include(promptTexts[1]!, "The user denied");

        // 2) Future agy replies directly after Deny -> completes without resuming.
        mode = "reply-after-deny";
        const turn2 = yield* runOne(2, "decline");
        const terminal2 = turn2.at(-1);
        assert.equal(
          terminal2?.type === "turn.terminal" ? terminal2.status : undefined,
          "completed",
        );
        assert.lengthOf(promptTexts, 3);

        // 3) User clicks Cancel -> cancels immediately without resuming (status=7 or status=6).
        mode = "cancel";
        const turn3 = yield* runOne(3, "cancel");
        const terminal3 = turn3.at(-1);
        assert.equal(
          terminal3?.type === "turn.terminal" ? terminal3.status : undefined,
          "cancelled",
        );
        assert.lengthOf(promptTexts, 4);

        mode = "cancel-status-6";
        const turn4 = yield* runOne(4, "cancel");
        const terminal4 = turn4.at(-1);
        assert.equal(
          terminal4?.type === "turn.terminal" ? terminal4.status : undefined,
          "cancelled",
        );
        assert.lengthOf(promptTexts, 5);

        mode = "cancel-with-buffered-thought";
        const turn5 = yield* runOne(5, "cancel");
        const terminal5 = turn5.at(-1);
        assert.equal(
          terminal5?.type === "turn.terminal" ? terminal5.status : undefined,
          "cancelled",
        );
        assert.lengthOf(promptTexts, 6);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps approval-card Cancel and Decline effective when an in-flight steer already superseded the owning prompt",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversationsDir, { recursive: true });
        let stepIdx = 0;
        const appendNativeStep = (stepType: number, status: number, payload: string) => {
          const db = new NodeSqlite.DatabaseSync(path.join(conversationsDir, "mock-session-1.db"));
          try {
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            db.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)").run(
              stepIdx++,
              stepType,
              status,
              Buffer.from(payload),
            );
          } finally {
            db.close();
          }
        };
        const instanceId = ProviderInstanceId.make("antigravity-perm-cancel-steer");
        const threadId = ThreadId.make("thread-antigravity-perm-cancel-steer");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        let outgoingResponse: ((requestId: string) => Effect.Effect<void>) | undefined;
        let prompt1Entered = yield* Deferred.make<void>();
        let steerDispatched = yield* Deferred.make<void>();
        let permissionSettled = yield* Deferred.make<void>();
        let turnPromptCount = 0;
        let writeNativeLog = true;
        const promptTexts: Array<string> = [];

        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          profileDirectory,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
              onOutgoingResponse: (requestId) =>
                input.onOutgoingResponse?.(requestId) ?? Effect.void,
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.tap(() =>
                Effect.sync(() => {
                  outgoingResponse = input.onOutgoingResponse;
                }),
              ),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermission = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    const text = payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n");
                    promptTexts.push(text);
                    const index = ++turnPromptCount;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (text.includes("The user denied")) {
                      yield* sessionUpdate!(
                        normalizeAntigravitySessionUpdate({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Recovered after steer denial." },
                          },
                        }),
                      );
                      return { stopReason: "end_turn" as const };
                    }
                    if (index === 1) {
                      yield* Deferred.succeed(prompt1Entered, undefined);
                      yield* Deferred.await(steerDispatched);
                      if (writeNativeLog) {
                        appendNativeStep(15, 3, "calling run_command");
                      }
                      const requestId = `perm-steer-${promptTexts.length}`;
                      yield* requestPermission!(
                        {
                          sessionId: "mock-session-1",
                          toolCall: {
                            toolCallId: `call_steer_${promptTexts.length}`,
                            kind: "execute",
                            title: "Run rm -rf /tmp/x",
                            rawInput: { CommandLine: "rm -rf /tmp/x" },
                          },
                          options: [
                            { optionId: "allow", name: "Allow", kind: "allow_once" },
                            { optionId: "reject", name: "Deny", kind: "reject_once" },
                          ],
                        },
                        { requestId, method: "session/request_permission" },
                      );
                      if (outgoingResponse !== undefined) {
                        yield* outgoingResponse(requestId);
                      }
                      if (writeNativeLog) {
                        appendNativeStep(
                          132,
                          7,
                          'permission check failed for run_command "rm -rf /tmp/x": user denied permission',
                        );
                      }
                      yield* Deferred.succeed(permissionSettled, undefined);
                      return { stopReason: "end_turn" as const };
                    }
                    yield* Deferred.succeed(steerDispatched, undefined);
                    yield* Deferred.await(permissionSettled);
                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });

        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-cancel-steer"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const runSteeredDecision = (ordinal: number, decision: "cancel" | "decline") =>
          Effect.gen(function* () {
            prompt1Entered = yield* Deferred.make<void>();
            steerDispatched = yield* Deferred.make<void>();
            permissionSettled = yield* Deferred.make<void>();
            turnPromptCount = 0;
            const turnInput = makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              modelSelection,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            });
            yield* session.startTurn(turnInput);
            yield* Deferred.await(prompt1Entered);
            const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            let providerTurnId:
              | Extract<
                  ProviderAdapter.ProviderAdapterV2Event,
                  { type: "provider_turn.updated" }
                >["providerTurn"]["id"]
              | undefined;
            while (providerTurnId === undefined) {
              const event = yield* Queue.take(events);
              seen.push(event);
              if (event.type === "provider_turn.updated") {
                providerTurnId = event.providerTurn.id;
              }
            }
            yield* session.steerTurn!({
              threadId,
              runId: turnInput.runId,
              providerThread,
              providerTurnId,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make(`message-steer-before-${decision}`),
                text: "focus on the tests too",
                attachments: [],
              },
            });
            while (true) {
              const event = yield* Queue.take(events);
              seen.push(event);
              if (
                event.type === "turn_item.updated" &&
                event.turnItem.type === "approval_request" &&
                event.turnItem.status === "waiting"
              ) {
                yield* session
                  .respondToRuntimeRequest({
                    requestId: event.turnItem.requestId,
                    decision,
                  })
                  .pipe(Effect.forkScoped({ startImmediately: true }));
              }
              if (event.type === "turn.terminal") return seen;
            }
          });

        // 1) Cancel on prompt 1 while steer prompt 2 is live -> cancelled without resuming.
        writeNativeLog = true;
        const cancelEvents = yield* runSteeredDecision(1, "cancel");
        const cancelTerminal = cancelEvents.at(-1);
        assert.equal(
          cancelTerminal?.type === "turn.terminal" ? cancelTerminal.status : undefined,
          "cancelled",
        );
        assert.lengthOf(
          promptTexts,
          2,
          "must not resume after Cancel even when superseded by steer",
        );

        // 2) Decline on prompt 1 while steer prompt 2 is live (without native SQLite log) -> resumes.
        writeNativeLog = false;
        const declineEvents = yield* runSteeredDecision(2, "decline");
        const declineTerminal = declineEvents.at(-1);
        assert.equal(
          declineTerminal?.type === "turn.terminal" ? declineTerminal.status : undefined,
          "completed",
        );
        assert.lengthOf(
          promptTexts,
          5,
          "must recover after Decline across in-flight steer even without native-log fallback",
        );
        assert.include(promptTexts[4]!, "The user denied");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 mid-turn restart recovery", () => {
  const writePlannerStep = (
    databasePath: string,
    index: number,
    options?: { readonly status?: number; readonly withToolCall?: boolean },
  ) => {
    const varint = (value: number) => {
      const bytes: number[] = [];
      let remaining = value;
      do {
        let byte = remaining & 0x7f;
        remaining >>>= 7;
        if (remaining > 0) byte |= 0x80;
        bytes.push(byte);
      } while (remaining > 0);
      return Buffer.from(bytes);
    };
    const protoField = (field: number, body: Uint8Array) =>
      Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
    const body =
      options?.withToolCall === true
        ? Buffer.concat([
            protoField(1, Buffer.from("Running tool.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ])
        : protoField(1, Buffer.from("Recovered reply."));
    const database = new NodeSqlite.DatabaseSync(databasePath);
    try {
      database.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
      );
      database
        .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
        .run(index, 15, options?.status ?? 3, 0, protoField(20, body));
    } finally {
      database.close();
    }
  };

  // regression: #47620 an off-by-one agy process emits usage_update and writes PLANNER_RESPONSE
  // DONE without settling session/prompt; verify shortly after usage_update and recycle the process.
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-silent-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const replyVerified = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-silent-verify-test");
        const selfInvocation = yield* resolveSelfInvocation();
        const baseFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          random: crypto,
          fileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) => {
            const runtimeOrdinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { ONICODE_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                start: () =>
                  runtime.start().pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        if (input.resumeSessionId !== undefined) {
                          resumedSessions.push(input.resumeSessionId);
                        }
                      }),
                    ),
                  ),
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                resumeSession: (targetSessionId, activationOptions) =>
                  Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                    Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                  ),
                prompt: (payload, promptOptions) => {
                  if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                  return Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered reply." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  });
                },
              })),
            );
          },
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((pending) =>
                  Deferred.succeed(pending ? pendingReplyHeld : replyVerified, undefined),
                ),
              ),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-antigravity-silent-verify");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-verify"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // While a queued wake reply is still pending, verification must leave the turn open.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blocked), "a pending wake reply must hold the unsettled turn");

        // Once the follow-up reply finishes with no pending wake, verification settles the turn.
        pendingReply = false;
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " Done." },
          },
        });
        writePlannerStep(databasePath, 1, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 9100, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");
        // The verifier reads background activity from disk before it takes the permit.
        yield* Deferred.await(replyVerified);

        // The next turn (such as a recurring scheduled run) replaces the wedged agy process.
        // Calling startTurn immediately also proves turn 1 already settled within the grace window.
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 2,
          }),
        );
        const [firstTerminal, secondTerminal] = [
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
        ];
        assert.equal(firstTerminal.status, "completed");
        assert.equal(firstTerminal.failure, null);
        assert.equal(secondTerminal.status, "completed");
        assert.equal(
          runtimeCount,
          2,
          "the wedged agy process must be replaced before the next run",
        );
        assert.deepEqual(resumedSessions, [sessionId]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: #53466 agy 1.5.15+ holds session/prompt open behind a running non-daemon
  // run_command even after PLANNER_RESPONSE DONE; detach the command as awaited background work
  // so queued turns run without cancelling or restarting agy, and wake when it finishes.
  it.effect(
    "detaches a running background command after reply end so queued turns run and its completion wakes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-agy-detach-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const turn2UsageSent = yield* Deferred.make<void>();
        const {
          session,
          command,
          usage,
          offers,
          send,
          startTurn,
          until,
          throughTerminal,
          cancels,
          prompts,
          releaseSteer,
          promptCallbacks,
        } = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.29", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            skipInitialUsage: true,
            onSteerPrompt: ({ send: sendUpdate }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Queued check-in answered." },
                });
                writePlannerStep(databasePath, 1, { status: 3 });
                yield* sendUpdate({
                  sessionUpdate: "usage_update",
                  used: 9000,
                  size: 1048576,
                });
                yield* Deferred.succeed(turn2UsageSent, undefined);
                return undefined;
              }),
          },
        );
        assert.isTrue(session.backgroundTasksEndWithProcess);

        // Turn 1 replies while the background command keeps running and emitting progress.
        yield* startTurn(1, false);
        const beforeDetach = yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const originalCommandItem = beforeDetach.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.isDefined(originalCommandItem);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("5 seconds");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: "step 10/100" },
        });
        yield* TestClock.adjust("6 seconds");
        const turn1Events = [...beforeDetach, ...(yield* throughTerminal)];
        const turn1Terminal = turn1Events.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        assert.equal(cancels(), 0, "detaching a running command must not send session/cancel");
        assert.isTrue(
          yield* Deferred.isDone(prompts[0]!.released!),
          "turn 1 must release foregroundIdle so queued turns can send",
        );
        const commandAtTurn1End = turn1Events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.equal(
          commandAtTurn1End?.type === "turn_item.updated" && commandAtTurn1End.turnItem.status,
          "running",
          "the detached command must stay running, not be marked completed",
        );
        const threadAtTurn1End = turn1Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn1End?.type === "provider_thread.updated"
            ? threadAtTurn1End.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: command.toolCallId,
              kind: "command",
              description: command.title,
              awaited: true,
            },
          ],
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Follow-up Turn 2 (queued user message) runs on the same agy session and also settles
        // without restarting agy while Turn 1's detached command is still running.
        yield* startTurn(2, false);
        yield* Deferred.await(turn2UsageSent);
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");
        assert.equal(cancels(), 0);
        assert.lengthOf(prompts, 2);
        assert.isTrue(yield* Deferred.isDone(prompts[1]!.released!));
        assert.isTrue(yield* session.hasPendingBackgroundWork!);
        const threadAtTurn2End = turn2Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn2End?.type === "provider_thread.updated"
            ? threadAtTurn2End.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: command.toolCallId,
              kind: "command",
              description: command.title,
              awaited: true,
            },
          ],
        );

        // When Turn 1's detached command finally finishes, it updates Turn 1's row and wakes Turn 3.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        const completedCommand = (yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            event.turnItem.status === "completed",
        )).at(-1);
        assert.equal(
          completedCommand?.type === "turn_item.updated" && completedCommand.turnItem.id,
          originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        );
        assert.lengthOf(offers, 1);
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(3, true);
        // Model takes 8 s before streaming its wake reply; continuation must wait past the 3 s debounce.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background fetch succeeded." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn3Events = yield* throughTerminal;
        const turn3Terminal = turn3Events.at(-1);
        assert.equal(turn3Terminal?.type === "turn.terminal" && turn3Terminal.status, "completed");
        assert.include(JSON.stringify(turn3Events), "Background fetch succeeded.");
        const threadAtTurn3End = turn3Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn3End?.type === "provider_thread.updated"
            ? threadAtTurn3End.providerThread.pendingBackgroundTasks
            : undefined,
          [],
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        yield* releaseSteer;
        yield* Queue.take(promptCallbacks);
        yield* Queue.take(promptCallbacks);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reports background_work.lost and fails detached awaited commands when agy exits between turns",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-crash-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const { session, command, usage, send, startTurn, until, throughTerminal, runtimeDies } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            { profileDirectory: profile, skipInitialUsage: true },
          );

        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        const turn1Events = yield* throughTerminal;
        const turn1Terminal = turn1Events.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Agent exits between turns while the detached awaited command is still running.
        yield* runtimeDies;
        const crashEvents = yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0,
        );
        const failedTool = crashEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.equal(
          failedTool?.type === "turn_item.updated" && failedTool.turnItem.status,
          "failed",
        );
        const lostEvent = crashEvents.find((event) => event.type === "background_work.lost");
        assert.isDefined(lostEvent);
        assert.deepEqual(lostEvent?.type === "background_work.lost" ? lostEvent.tasks : undefined, [
          {
            taskId: command.toolCallId,
            kind: "command",
            description: command.title,
            command: command.title,
            awaited: true,
          },
        ]);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "cleans up prior detached commands and emits background_work.lost when a later turn retires for inactivity",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-retire-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const { session, command, usage, send, startTurn, until, throughTerminal } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              skipInitialUsage: true,
              onSteerPrompt: () => Effect.undefined,
            },
          );

        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        yield* throughTerminal;
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Turn 2 sends a silent prompt that hangs past the 15-minute inactivity watchdog.
        yield* startTurn(2, false);
        const retireFiber = yield* throughTerminal.pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* TestClock.adjust("15 minutes");
        const turn2Events = yield* Fiber.join(retireFiber);
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "failed");

        const failedTool = turn2Events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.equal(
          failedTool?.type === "turn_item.updated" && failedTool.turnItem.status,
          "failed",
          "prior turn's detached command must terminate when the watchdog kills the runtime",
        );
        const lostEvent = turn2Events.find((event) => event.type === "background_work.lost");
        assert.isDefined(lostEvent);
        assert.equal(
          lostEvent?.type === "background_work.lost" && lostEvent.tasks[0]?.taskId,
          command.toolCallId,
        );
        const clearedThread = turn2Events.find(
          (event) =>
            event.type === "provider_thread.updated" &&
            Array.isArray(event.providerThread.pendingBackgroundTasks) &&
            event.providerThread.pendingBackgroundTasks.length === 0,
        );
        assert.isDefined(clearedThread);
        const finalThread = turn2Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          finalThread?.type === "provider_thread.updated"
            ? (finalThread.providerThread.pendingBackgroundTasks ?? [])
            : undefined,
          [],
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "expires a silent detached awaited command after the post-settle hold timeout while active progress extends it",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-expiry-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const { session, command, usage, send, startTurn, until, throughTerminal } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            { profileDirectory: profile, skipInitialUsage: true },
          );

        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        const turn1Events = yield* throughTerminal;
        const turn1Terminal = turn1Events.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Progress updates on the detached command extend its 30-minute quiet window.
        yield* TestClock.adjust("20 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: "still working at 20m" },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            JSON.stringify(event.turnItem).includes("still working at 20m"),
        );
        yield* TestClock.adjust("20 minutes");
        assert.isTrue(
          yield* session.hasPendingBackgroundWork!,
          "detached command must stay awaited until 30 minutes of silence since last progress",
        );

        // Once 30 silent minutes pass, the detached awaited hold expires, clears pendingBackgroundTasks,
        // unblocks idle release, and closes the silent tool row.
        yield* TestClock.adjust("11 minutes");
        const expiryEvents = yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            Array.isArray(event.providerThread.pendingBackgroundTasks) &&
            event.providerThread.pendingBackgroundTasks.length === 0,
        );
        const clearedThread = expiryEvents.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.equal(
          clearedThread?.type === "provider_thread.updated" && clearedThread.sessionScoped,
          true,
          "idle detached expiry must emit a sessionScoped provider_thread.updated",
        );
        const expiredTool = expiryEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.equal(
          expiredTool?.type === "turn_item.updated" && expiredTool.turnItem.status,
          "completed",
          "expired silent detached command must not remain running forever",
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // A late in_progress update must not resurrect the expired tool row back to running,
        // while a late authoritative failure still corrects the original row.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: "stale trailing chunk" },
        });
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "failed",
          rawOutput: { output: "Command exited with code 1.", exit_code: 1 },
        });
        const lateFailedEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            event.turnItem.status === "failed",
        );
        assert.isFalse(
          lateFailedEvents.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
              event.turnItem.status === "running",
          ),
          "late in_progress update after expiry must never emit a running turn_item update",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a detached awaited command via awaitBackgroundTasks and keeps late row updates alive",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-release-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const { session, providerThread, command, usage, send, startTurn, until, throughTerminal } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            { profileDirectory: profile, skipInitialUsage: true },
          );

        yield* startTurn(1, false);
        const beforeDetach = yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const originalCommandItem = beforeDetach.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.isDefined(originalCommandItem);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        yield* throughTerminal;
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Releasing after detach (when activeTurn is null) unmarks the command, clears
        // pendingBackgroundTasks, and unblocks idle release.
        const released = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["mock-session-1/task-2"],
          awaited: false,
        });
        assert.deepEqual(released.matched, ["mock-session-1/task-2"]);
        const releaseEvents = yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            Array.isArray(event.providerThread.pendingBackgroundTasks) &&
            event.providerThread.pendingBackgroundTasks.length === 0,
        );
        const releasedThread = releaseEvents.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.equal(
          releasedThread?.type === "provider_thread.updated" && releasedThread.sessionScoped,
          true,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // An unknown opaque id with awaited:true while idle must not resurrect a released command.
        const unknownAwait = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["unknown-opaque-id"],
          awaited: true,
        });
        assert.deepEqual(unknownAwait.matched, []);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // Passing the exact toolCallId can re-await it, and releasing by exact id clears it again.
        const reawaited = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: true,
        });
        assert.deepEqual(reawaited.matched, [command.toolCallId]);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);
        const reReleased = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: false,
        });
        assert.deepEqual(reReleased.matched, [command.toolCallId]);
        yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            Array.isArray(event.providerThread.pendingBackgroundTasks) &&
            event.providerThread.pendingBackgroundTasks.length === 0,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        // The released detached command's original row still updates if it finishes later.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Dev server stopped.", exit_code: 0 },
        });
        const completedUpdate = (yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            event.turnItem.status === "completed",
        )).at(-1);
        assert.equal(
          completedUpdate?.type === "turn_item.updated" && completedUpdate.turnItem.id,
          originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases only the named detached awaited command when awaitBackgroundTasks passes its toolCallId",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-selective-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const {
          session,
          providerThread,
          command,
          usage,
          offers,
          send,
          startTurn,
          until,
          throughTerminal,
        } = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.29", holdsFirstPrompt: true },
          { profileDirectory: profile, skipInitialUsage: true },
        );

        const secondCommand = {
          toolCallId: "call_second_bg",
          kind: "execute" as const,
          title: "npm run watch",
          rawInput: { CommandLine: "npm run watch", WaitMsBeforeAsync: 10000 },
        };

        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        yield* send({
          sessionUpdate: "tool_call",
          ...secondCommand,
          status: "in_progress",
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === secondCommand.toolCallId,
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        yield* throughTerminal;
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Release only the first command by its exact toolCallId; the second stays awaited.
        const released = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: false,
        });
        assert.deepEqual(released.matched, [command.toolCallId]);
        const afterFirstRelease = yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.pendingBackgroundTasks?.length === 1,
        );
        const remainingThread = afterFirstRelease.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          remainingThread?.type === "provider_thread.updated"
            ? remainingThread.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: secondCommand.toolCallId,
              kind: "command",
              description: secondCommand.title,
              awaited: true,
            },
          ],
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Releasing the already-released exact toolCallId again must be a no-op (not release secondCommand).
        const duplicateRelease = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: false,
        });
        assert.deepEqual(duplicateRelease.matched, []);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Completing the remaining awaited command normally wakes its continuation and then
        // releases hasPendingBackgroundWork even while the unawaited first command keeps running
        // and Turn 1's wire prompt remains open.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...secondCommand,
          status: "completed",
          rawOutput: { output: "watch finished", exit_code: 0 },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === secondCommand.toolCallId &&
            event.turnItem.status === "completed",
        );
        assert.lengthOf(offers, 1);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(2, true);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Watch finished while first command keeps running." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const wakeEvents = yield* throughTerminal;
        const wakeTerminal = wakeEvents.at(-1);
        assert.equal(wakeTerminal?.type === "turn.terminal" && wakeTerminal.status, "completed");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases hasPendingBackgroundWork when a detached awaited command finishes normally without continuations and re-pins on re-await",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-nocont-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const { session, providerThread, command, usage, send, startTurn, until, throughTerminal } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            { profileDirectory: profile, skipInitialUsage: true, withoutContinuation: true },
          );

        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        // Mid-turn, an active unfinalized prompt must not block worktree handoff.
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        yield* throughTerminal;
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Releasing and re-awaiting without continuationRequests still toggles hasPendingBackgroundWork.
        const released = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: false,
        });
        assert.deepEqual(released.matched, [command.toolCallId]);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        const reawaited = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [command.toolCallId],
          awaited: true,
        });
        assert.deepEqual(reawaited.matched, [command.toolCallId]);
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Normal completion releases hasPendingBackgroundWork even while Turn 1's wire prompt stays open.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Done.", exit_code: 0 },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            event.turnItem.status === "completed",
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "isolates active-turn opaque awaitBackgroundTasks from earlier detached commands and keeps turn-closing tool updates run-scoped",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-detach-isolation-",
        });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const turn2Started = yield* Deferred.make<void>();
        const releaseTurn2 = yield* Deferred.make<void>();
        const { session, providerThread, command, usage, send, startTurn, until, throughTerminal } =
          yield* openSessionWithRunningCommand(
            { WaitMsBeforeAsync: 10000 },
            undefined,
            { agentVersion: "1.5.29", holdsFirstPrompt: true },
            {
              profileDirectory: profile,
              skipInitialUsage: true,
              onSteerPrompt: ({ send: sendUpdate }) =>
                Effect.gen(function* () {
                  yield* sendUpdate({
                    sessionUpdate: "tool_call",
                    toolCallId: "call_turn2_cmd",
                    kind: "execute",
                    title: "npm run dev",
                    rawInput: { CommandLine: "npm run dev", WaitMsBeforeAsync: 10000 },
                    status: "in_progress",
                  });
                  yield* sendUpdate({
                    sessionUpdate: "tool_call",
                    toolCallId: "call_turn2_read",
                    kind: "read",
                    title: "Read config.ts",
                    status: "in_progress",
                  });
                  yield* Deferred.succeed(turn2Started, undefined);
                  yield* Deferred.await(releaseTurn2);
                  yield* sendUpdate({
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Turn 2 done." },
                  });
                  writePlannerStep(databasePath, 1, { status: 3 });
                  yield* sendUpdate({
                    sessionUpdate: "usage_update",
                    used: 9500,
                    size: 1048576,
                  });
                  return { stopReason: "end_turn" as const };
                }),
            },
          );

        const releasedCommand = {
          toolCallId: "call_turn1_released",
          kind: "execute" as const,
          title: "npm run preview",
          rawInput: { CommandLine: "npm run preview", WaitMsBeforeAsync: 10000 },
        };

        // Turn 1 detaches two commands, then releases the second so only `command` stays awaited.
        yield* startTurn(1, false);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        yield* send({
          sessionUpdate: "tool_call",
          ...releasedCommand,
          status: "in_progress",
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === releasedCommand.toolCallId,
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("10 seconds");
        yield* throughTerminal;
        yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: [releasedCommand.toolCallId],
          awaited: false,
        });
        yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.pendingBackgroundTasks?.length === 1,
        );

        // Turn 2 runs a live command and an open foreground read.
        yield* startTurn(2, false);
        yield* Deferred.await(turn2Started);
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_turn2_read",
        );

        // Opaque awaited:true during Turn 2 must NOT resurrect Turn 1's released command.
        const liveAwait = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["mock-session-1/task-turn2"],
          awaited: true,
        });
        assert.deepEqual(liveAwait.matched, ["mock-session-1/task-turn2"]);

        // Opaque awaited:false during Turn 2 releases Turn 2's live command only, keeping Turn 1's `command` awaited.
        const liveRelease = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["mock-session-1/task-turn2"],
          awaited: false,
        });
        assert.deepEqual(liveRelease.matched, ["mock-session-1/task-turn2"]);

        // Repeating the opaque live release while Turn 2 is active must NOT fall through to Turn 1's detached wait.
        const repeatLiveRelease = yield* session.awaitBackgroundTasks!({
          providerThread,
          taskIds: ["mock-session-1/task-turn2"],
          awaited: false,
        });
        assert.deepEqual(repeatLiveRelease.matched, []);

        yield* Deferred.succeed(releaseTurn2, undefined);
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");

        // Turn 1's awaited command survived Turn 2's opaque release, and Turn 1's released command stayed unawaited.
        const threadAtTurn2End = turn2Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn2End?.type === "provider_thread.updated"
            ? threadAtTurn2End.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: command.toolCallId,
              kind: "command",
              description: command.title,
              awaited: true,
            },
          ],
        );

        // Foreground tool terminalization during finishClaimedTurn must remain run-scoped (not sessionScoped).
        const closedRead = turn2Events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_turn2_read" &&
            event.turnItem.status === "completed",
        );
        assert.isDefined(closedRead);
        assert.notEqual(
          closedRead?.type === "turn_item.updated" ? closedRead.sessionScoped : undefined,
          true,
          "turn-closing foreground tool updates must stay run-scoped for RunExecutionService",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  // Guard: do not detach a running command when the native log still records pending tool calls.
  it.effect("keeps an open prompt running when PLANNER_RESPONSE still has pending tool calls", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "oni-agy-toolcall-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const databasePath = path.join(conversations, "mock-session-1.db");

      const { events, send, usage, startTurn, until } = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.29", holdsFirstPrompt: true },
        { profileDirectory: profile, skipInitialUsage: true },
      );
      yield* startTurn(1, false);
      yield* until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      writePlannerStep(databasePath, 0, {
        status: 3,
        withToolCall: true,
      });
      yield* send(usage);
      yield* TestClock.adjust("2 minutes");
      const later = yield* Queue.clear(events);
      assert.isFalse(later.some((event) => event.type === "turn.terminal"));
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 Stop on an unsettled prompt must recycle the desynchronized agy process.
  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let runtimeCount = 0;
      let firstRuntimePrompts = 0;
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-stop-recycle-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) => {
          const runtimeOrdinal = ++runtimeCount;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              start: () =>
                runtime.start().pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (input.resumeSessionId !== undefined) {
                        resumedSessions.push(input.resumeSessionId);
                      }
                    }),
                  ),
                ),
              resumeSession: (targetSessionId, activationOptions) =>
                Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                  Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                ),
              cancel:
                runtimeOrdinal === 1
                  ? Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid)
                  : runtime.cancel,
              prompt: (payload, promptOptions) => {
                if (runtimeOrdinal > 1 || ++firstRuntimePrompts > 1) {
                  return runtime.prompt(payload, promptOptions);
                }
                return Effect.gen(function* () {
                  if (promptOptions?.dispatched) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  yield* Deferred.succeed(promptStarted, undefined);
                  yield* Deferred.await(promptCancelled);
                  return { stopReason: "cancelled" as const };
                });
              },
            })),
          );
        },
      });
      const threadId = ThreadId.make("thread-antigravity-stop-recycle");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-stop-recycle"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
        }),
      );
      yield* Deferred.await(promptStarted);
      const startedTurn = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      yield* session.interruptTurn({
        providerThread,
        providerTurnId: startedTurn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "interrupted");

      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
      );
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.equal(
        runtimeCount,
        2,
        "Stop on an unsettled Antigravity prompt must replace the runtime process",
      );
      assert.deepEqual(resumedSessions, ["mock-session-1"]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: #47620 agy auto-resumes interrupted turns during startup before session/resume
  // attaches client MCP servers; cancel that auto-resume before RestartContinuation prompts.
  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
    {
      label: "skips cancel on a regular turn after session/resume",
      restartContinuation: false,
      withDetachedSubagent: false,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-resume-" });
      const subagentRecordPath = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "subagents",
        "child-1.json",
      );
      if (withDetachedSubagent) {
        const write = (conversationId: string, kind: string, name: string, value: unknown) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        };
        yield* write("mock-session-1", "subagents", "child-1.json", {});
        yield* write("child-1", "messages", "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
        });
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const ops: Array<"cancel" | "prompt"> = [];
      const instanceId = ProviderInstanceId.make("antigravity-resume-cancel-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory: profile,
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { ONICODE_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              cancel: Effect.sync(() => void ops.push("cancel")).pipe(
                Effect.andThen(runtime.cancel),
              ),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  ops.push("prompt");
                  // Clear the detached child after pre-prompt checks so turn 1 can settle.
                  if (withDetachedSubagent && ops.length === 1) {
                    yield* fileSystem.remove(subagentRecordPath).pipe(Effect.ignore);
                  }
                  return yield* runtime.prompt(payload, promptOptions);
                }),
            })),
          ),
      });
      const threadId = ThreadId.make("thread-antigravity-resume-cancel");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-resume-cancel"),
        initialNativeThreadId: "mock-session-1",
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageCreatedBy: restartContinuation ? "agent" : "user",
          messageCreationSource: restartContinuation ? "server" : "web",
          messageText: restartContinuation ? "Continue where you left off." : "Hello",
        }),
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "completed");

      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
        // A second continuation proves the first prompt consumed the resume marker.
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "advertises activeSteeringConfirmsRead on static capabilities when profileDirectory is configured",
    () =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        const baseOptions = {
          instanceId: ProviderInstanceId.make("antigravity"),
          selfInvocation,
          makeRuntime: () => Effect.die("unused"),
          withProcess: <A, E, R>(_stop: Effect.Effect<void>, task: Effect.Effect<A, E, R>) => task,
          defaultModel: Effect.undefined,
        };
        const withProfile = yield* makeAntigravityAdapterV2({
          ...baseOptions,
          profileDirectory: "/tmp/antigravity-profile",
        });
        const withProfileCaps = yield* withProfile.getCapabilities();
        assert.isTrue(withProfileCaps.turns.supportsActiveSteering);
        assert.isTrue(withProfileCaps.turns.activeSteeringConfirmsRead);

        const withoutProfile = yield* makeAntigravityAdapterV2(baseOptions);
        const withoutProfileCaps = yield* withoutProfile.getCapabilities();
        assert.isTrue(withoutProfileCaps.turns.supportsActiveSteering);
        assert.isUndefined(withoutProfileCaps.turns.activeSteeringConfirmsRead);
      }).pipe(Effect.provide(layerSession)),
  );
});
