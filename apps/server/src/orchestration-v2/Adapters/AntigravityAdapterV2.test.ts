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
import {
  CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS,
  PULL_REQUEST_LINKING_INSTRUCTIONS,
} from "@onicode/provider-core/server/runtimeInstructions";
import * as TestProviderHost from "@onicode/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@onicode/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import * as IdAllocator from "@onicode/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as McpBridgeReadiness from "../../mcp/McpBridgeReadiness.ts";
import * as CodeModeBoundary from "../../codeMode/CodeModeBoundary.ts";
import { runCodeInputDigest, runCodeSha256 } from "../../codeMode/codeModeHash.ts";
import { testBoundaryLayer } from "../../codeMode/codeModeTestkit.ts";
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
  it.effect("loads Onicode as a profile plugin and runs every thread in code mode", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* flavor.onicodeDelivery!, "plugin");
      assert.isTrue(yield* flavor.supportsCodeMode!);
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

  it("keeps the question card to the agent's own options so a typed answer cannot be sent", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_2", [
        { optionId: "opt-main", name: "main", kind: "allow_once" },
        { optionId: "opt-dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.strictEqual(question?.question.allowCustomAnswer, false);
    assert.deepEqual(
      question?.question.options.map((option) => option.value),
      ["opt-main", "opt-dev"],
    );
    assert.deepEqual(question?.respond({ interaction_2: "opt-dev" }), {
      outcome: { outcome: "selected", optionId: "opt-dev" },
    });
  });

  it("shows each ask_question question as the question body, not the generic form message", () => {
    // agy's ask_question puts each question in its field's title, with no description,
    // and a generic count in the form message.
    const choice = (title: string) => ({
      type: "string",
      title,
      oneOf: [
        { const: "npm", title: "npm" },
        { const: "pnpm", title: "pnpm" },
      ],
    });
    const form = flavor.extractElicitationForm?.({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q0: choice("Which package manager should this new TypeScript project use?"),
          q0_other: { type: "string", title: "Other" },
          q1: choice("Which package manager should the docs site use?"),
          q1_other: { type: "string", title: "Other" },
        },
      },
    } as EffectAcpSchema.CreateElicitationRequest);
    assert.deepEqual(
      form?.questions.map((question) => question.question),
      [
        "Which package manager should this new TypeScript project use?",
        "Which package manager should the docs site use?",
      ],
    );
    for (const question of form?.questions ?? []) {
      assert.notStrictEqual(question.header, question.question);
    }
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
          selfInvocation: undefined as never,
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
      yield* decision.onDecision(false);
      const grant = { threadId, cwd: "/workspace/repo-tools", digest: "digest-1" };
      assert.isFalse(yield* grants.consumePushHooks(grant));
      yield* decision.onDecision(true);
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
  const policyIn = (runtimeMode: "auto" | "approval-required") => ({
    runtimeMode,
    interactionMode: "default" as const,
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
  const keyFor = (code: string) => ({
    threadId,
    codeSha256: runCodeSha256({ code }),
    inputDigest: runCodeInputDigest({ code }),
  });
  const services = Layer.mergeAll(
    CodeModeGrants.layer,
    McpProviderSessions.layer,
    testBoundaryLayer,
  );
  const codeModeFlavor = Effect.fnUntraced(function* (
    decide?: (
      decision: CodeModeBoundary.BoundaryDecision,
      input: CodeModeBoundary.BoundaryInput,
    ) => CodeModeBoundary.BoundaryDecision,
  ) {
    const boundary = yield* CodeModeBoundary.CodeModeBoundary;
    const grants = yield* CodeModeGrants.CodeModeGrants;
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    const allowed: Array<string> = [];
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
      codeModeGrants: grants,
      mcpSessions: sessions,
      codeModeBoundary: {
        card: boundary.card,
        allowServers: (_threadId, decision) =>
          Effect.sync(() => void allowed.push(...(decision.offerServers ?? []))),
        decide: (input) =>
          boundary
            .decide(input)
            .pipe(Effect.map((decision) => decide?.(decision, input) ?? decision)),
      },
    });
    return { flavor, grants, sessions, allowed };
  });

  it.effect.each(shapes)(
    "claims %s, refuses allow_always, and decides on the whole input without toolSummary",
    ([, shape]) =>
      Effect.gen(function* () {
        const { flavor, grants, sessions } = yield* codeModeFlavor();
        assert.isTrue(flavor.claimsPermission?.(shape));
        assert.deepEqual(
          flavor.answerablePermissionOptions?.(shape).map((option) => option.kind),
          ["allow_once", "reject_once"],
        );
        yield* sessions.setLiveSessionMode(threadId, "auto");
        const decision = yield* flavor.onicodePermission!({
          threadId,
          policy: policyIn("auto"),
          request: shape,
        });
        assert.deepEqual(decision, { _tag: "Allow" });
        const grant = yield* grants.peek(keyFor(READ));
        assert.strictEqual(grant?.stage, "approved");
        assert.strictEqual(grant?.source, "parity");
        assert.isTrue(
          yield* grants.takeClaim({ threadId, codeSha256: runCodeSha256({ code: READ }) }),
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("claims neither run_code inside tool_call nor another Onicode tool", () =>
    Effect.gen(function* () {
      const { flavor } = yield* codeModeFlavor();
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
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "asks on the code-mode card, deciding under the mode agy last reported, else default",
    () =>
      Effect.gen(function* () {
        const liveModes: Array<string> = [];
        const { flavor, grants, sessions, allowed } = yield* codeModeFlavor((decision, input) => {
          liveModes.push(input.liveMode);
          return { ...decision, offerServers: ["linear"] };
        });
        yield* flavor.onicodePermission!({
          threadId,
          policy: policyIn("approval-required"),
          request: titled("return 1;"),
        });
        yield* sessions.setLiveSessionMode(threadId, "accept-edits");
        const decision = yield* flavor.onicodePermission!({
          threadId,
          policy: policyIn("approval-required"),
          request: titled(READ),
        });
        assert.deepEqual(liveModes, ["default", "accept-edits"]);
        assert.strictEqual(decision?._tag, "Ask");
        if (decision?._tag !== "Ask") return;
        assert.strictEqual(decision.card.codeMode?.script, READ);
        assert.isUndefined(decision.card.pushHooks);
        assert.deepEqual(decision.card.extraOptions, [
          { decision: "acceptForSession", label: "Allow linear in this thread" },
        ]);
        assert.isUndefined(yield* grants.peek(keyFor(READ)));
        yield* decision.onDecision(false, true);
        assert.isUndefined(yield* grants.peek(keyFor(READ)));
        yield* decision.onDecision(true);
        const grant = yield* grants.peek(keyFor(READ));
        assert.strictEqual(grant?.stage, "approved");
        assert.strictEqual(grant?.source, "user_card");
        assert.deepEqual(allowed, []);
        yield* decision.onDecision(true, true);
        assert.deepEqual(allowed, ["linear"]);
        assert.isTrue(
          yield* grants.takeClaim({ threadId, codeSha256: runCodeSha256({ code: READ }) }),
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("a Reject or undecodable input answers allow; a deny entry answers reject", () =>
    Effect.gen(function* () {
      const forced: { deny: boolean } = { deny: false };
      const { flavor, grants } = yield* codeModeFlavor((decision) =>
        forced.deny ? { ...decision, _tag: "Deny" } : decision,
      );
      const policy = policyIn("approval-required");
      const rejected = "eval('x');";
      // The call goes through with no grant, and the entry's own decide returns the error.
      assert.deepEqual(
        yield* flavor.onicodePermission!({ threadId, policy, request: titled(rejected) }),
        { _tag: "Allow" },
      );
      assert.isUndefined(yield* grants.peek(keyFor(rejected)));
      assert.isTrue(
        yield* grants.takeClaim({ threadId, codeSha256: runCodeSha256({ code: rejected }) }),
      );
      assert.deepEqual(
        yield* flavor.onicodePermission!({ threadId, policy, request: titled(42) }),
        { _tag: "Allow" },
      );
      forced.deny = true;
      assert.deepEqual(
        yield* flavor.onicodePermission!({ threadId, policy, request: titled(READ) }),
        { _tag: "Deny" },
      );
      assert.isUndefined(yield* grants.peek(keyFor(READ)));
    }).pipe(Effect.provide(services)),
  );

  it.effect("appends the docs index only for a credential that carries code mode", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const appended: Array<string | undefined> = [];
      const index = "Code mode docs: /state/code-mode-docs/b1/index.md";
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
            };
          }),
      });
      const start = (capabilities: ReadonlyArray<string>) =>
        flavor.makeRuntime({
          cwd: "/workspace/repo",
          mcpServers: [],
          threadId,
          mcpCapabilities: new Set(capabilities),
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      yield* start([]);
      assert.deepEqual(events, ["spawn"]);
      assert.deepEqual(appended, [PULL_REQUEST_LINKING_INSTRUCTIONS]);
      yield* start(["code-mode"]);
      assert.deepEqual(events, ["spawn", "dirs", "spawn"]);
      assert.strictEqual(
        appended[1],
        `${CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS}\n\n${index}\nRe-read paths from the exec journal after compaction.`,
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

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
  it.effect("Stop during the wait settles the prompt without sending it to agy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const calls: Array<string> = [];
      const inner = {
        prompt: () =>
          Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
        cancel: Effect.sync(() => void calls.push("cancel")),
      } as unknown as RuntimeService;
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
        random: undefined as never,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: { command: "/opt/onicode/node", entrypoint: undefined },
        makeRuntime: () => Effect.succeed(inner),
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

      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(dispatched));
      assert.deepEqual(calls, ["cancel"]);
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
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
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
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            ONICODE_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { ONICODE_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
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
            }),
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
                                  working.length > 0 &&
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
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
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

  it.effect("keeps a silent scheduled wake in its run past the command hold bound", () =>
    Effect.gen(function* () {
      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_schedule",
              kind: "other",
              title: "Run schedule",
              status: "in_progress",
              rawInput: { DurationSeconds: 3600, Prompt: "Continue the task" },
            },
          ],
        });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* TestClock.adjust("61 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_schedule",
        status: "completed",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Picked the task back up." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(
        JSON.stringify(run),
        "Picked the task back up.",
        "the wake reply stays in the run",
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an unanswered question open past the command hold bound", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled, requestPermission } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const question = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
          options: [
            { optionId: "3000", name: "3000", kind: "allow_once" },
            { optionId: "8080", name: "8080", kind: "allow_once" },
          ],
        },
        { requestId: "question-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("31 minutes");
      yield* Fiber.interrupt(question);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(run), "Here is the chart.", "the question kept the run open");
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
  it.effect(
    "keeps the run open when a background command finishes before end_turn with an unread wake",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-agy-pre-settle-",
        });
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
        const cmd = {
          toolCallId: "call_mix",
          kind: "execute",
          title: "python3 voice.py mix",
          rawInput: { CommandLine: "python3 voice.py mix", WaitMsBeforeAsync: 10000 },
        } as const;
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd, status: "in_progress" },
              {
                sessionUpdate: "tool_call_update",
                ...cmd,
                status: "completed",
                rawOutput: { output: "mixed.mp4", exit_code: 0 },
              },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");

        yield* TestClock.adjust("9 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Mix finished." },
        });
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Mix finished." })}\n`,
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Mix finished.");
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy names its background commands `<session>/task-<n>`; the agent passes that to
  // oni_background_wait, which must not fail since the adapter already holds the run open.
  it.effect("accepts oni_background_wait for a command it already tracks", () =>
    Effect.gen(function* () {
      const { session, providerThread, startTurn, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      assert.isTrue(
        session.providerSession.capabilities.tools.supportsBackgroundWait,
        "Antigravity must advertise supportsBackgroundWait so oni_background_wait is exposed",
      );
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const taskIds = ["mock-session-1/task-2"];
      assert.isDefined(session.awaitBackgroundTasks, "oni_background_wait must not be unsupported");
      const result = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: true,
      });
      assert.deepEqual(result.matched, taskIds);
    }).pipe(Effect.provide(layerSession)),
  );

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

  it.effect("wakes the thread when a released command ends while its run finalizes", () =>
    Effect.gen(function* () {
      const finalizeGate = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
          finalizeGate,
        });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(finalizeGate.reached);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* Deferred.succeed(finalizeGate.release, undefined);
      yield* run.throughTerminal;
      assert.lengthOf(offers, 1, "a completion during finalization still wakes the thread");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a released command's row when its agent exits", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* run.throughTerminal;
      yield* run.runtimeDies;
      yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "failed",
      );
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
      assert.isDefined(terminal.pollUnsafe(), "the silent turn should retire at its deadline");
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");

      yield* opened.releaseSteer;
      yield* opened.startTurn(2, false);
      const next = (yield* opened.throughTerminal).at(-1);
      assert.equal(next?.type === "turn.terminal" && next.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("rejects a steer that has yet to dispatch when the silent turn times out", () =>
    Effect.gen(function* () {
      const steerDispatchGate = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        { initialToolCalls: [], steerDispatchGate },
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

      yield* TestClock.adjust("14 minutes");
      const steer = yield* opened.session
        .steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("check-in-before-deadline"),
            text: "Are you still working?",
            attachments: [],
          },
        })
        .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(steerDispatchGate.reached);

      yield* TestClock.adjust("1 minute");
      assert.isDefined(terminal.pollUnsafe());
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.isDefined(steer.pollUnsafe(), "a steer awaiting dispatch should end with the turn");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(steer)));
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

  it.effect("steers a run held open by a detached subagent without stopping it", () =>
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
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's subagents");
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // agy answers a steered prompt only when the next one arrives, so a steered turn can stay open
  // for hours; a child that reported meanwhile must not keep showing as running.
  it.effect("idles a detached subagent that reports while a steered prompt is still open", () =>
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
      const launched = prompt.findLast((event) => event.type === "subagent.updated");
      assert.equal(launched?.type === "subagent.updated" && launched.subagent.status, "running");
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {
        state: "SUBAGENT_STATE_KILLED",
      });
      yield* send(usage);
      // Events stay ordered, so an idle the usage update caused arrives before this reply.
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking the footnotes now." },
      });
      const midTurn = yield* until((event) =>
        JSON.stringify(event).includes("Checking the footnotes now."),
      );
      assert.include(
        midTurn.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        ),
        "idle",
        "a reported, killed subagent must leave running before the steered prompt settles",
      );
      yield* opened.releaseSteer;
    }).pipe(Effect.provide(layerSession)),
  );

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
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.undefined,
      });
      return Layer.mergeAll(
        layerSession,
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
              git,
            ),
          ),
        ),
      );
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

    it.effect("does not anchor on pre-tool progress narration cleared by a tool call", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-narration-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the files." },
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
          message: makeSteerMessage(steerId, "Also check tests"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The first file looks correct. Checking the second." },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "in_progress",
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "completed",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Both files look good." },
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All tests pass too." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const run = yield* until((event) => event.type === "turn.terminal");

        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "Both files look good.");
        assert.notInclude(
          finalAssistantTexts(run),
          "The first file looks correct. Checking the second.",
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
      "closes an open finished prior reply before an immediate steer chunk even after a known tool update",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              onSteerPrompt: ({ send: emit }) =>
                emit({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Immediate steer reply." },
                }).pipe(Effect.as(undefined)),
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;

          yield* startTurn(1, false);
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "I'll render once the fetch finishes.",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // A progress update for an already-known tool after usage_update must not reopen replyOpen.
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "in_progress",
          });

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage("message-antigravity-post-settle", "Follow up immediately"),
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(run), []);
          const finals = finalAssistantTexts(run);
          const completedAssistantTexts = run.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed"
              ? [event.turnItem.text]
              : [],
          );
          assert.include(finals, "I'll render once the fetch finishes.");
          assert.include(completedAssistantTexts, "Immediate steer reply.");
          assert.isFalse(
            completedAssistantTexts.some(
              (text) =>
                text.includes("I'll render once the fetch finishes.") &&
                text.includes("Immediate steer reply."),
            ),
            "immediate steer reply must not merge into the previous assistant segment",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("releases a deferred steer before a steer-side permission request", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            runtimeMode: "approval-required",
          },
        );
        const { session, providerThread, usage, send, startTurn, until, requestPermission } =
          opened;
        const steerId = MessageId.make("message-antigravity-permission-steer");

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
          message: makeSteerMessage(steerId, "Run the build"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Original answer." },
        });
        yield* send(usage);

        // Steer's very first action is a permission request for a new tool call.
        const approvalFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_steer_build",
              kind: "execute",
              title: "pnpm build",
              rawInput: { CommandLine: "pnpm build" },
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
          { requestId: "req-steer-build", method: "session/request_permission" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        const throughApproval = yield* until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        const steerCompletedIndex = throughApproval.findIndex(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerId &&
            event.status === "completed" &&
            event.atPromptStart === true,
        );
        const approvalIndex = throughApproval.findIndex(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.isAtLeast(steerCompletedIndex, 0);
        assert.isBelow(steerCompletedIndex, approvalIndex);
        assert.include(finalAssistantTexts(throughApproval), "Original answer.");

        yield* Fiber.interrupt(approvalFiber);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_steer_build",
          kind: "execute",
          title: "pnpm build",
          status: "completed",
          rawOutput: { output: "ok", exit_code: 0 },
        });
        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "reverts a prematurely released steer back to pending when a gated busy error arrives",
      () =>
        Effect.gen(function* () {
          const rejectBusy = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ attempt }) =>
                attempt === 1
                  ? Deferred.await(rejectBusy).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new EffectAcpErrors.AcpRequestError({
                            method: "session/prompt",
                            code: -32000,
                            errorMessage: "Agent is already processing a prompt",
                          }),
                        ),
                      ),
                    )
                  : Effect.undefined,
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steer1 = MessageId.make("message-antigravity-gated-busy-1");
          const steer2 = MessageId.make("message-antigravity-gated-busy-2");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working on prompt 1." },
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
            message: makeSteerMessage(steer1, "First gated busy steer"),
          });

          // Prompt 1 emits usage + continuation while steer 1's RPC is still in flight, then busy rejects.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part A." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part B." },
          });
          yield* Deferred.succeed(rejectBusy, undefined);

          // Steer 2 supersedes steer 1 before steer 1 retries.
          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steer2, "Second steer"),
          });
          yield* TestClock.adjust("1500 millis");
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply to steer 2." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          const steer1Events = steerEvents(run).filter(([id]) => id === steer1);
          assert.equal(
            steer1Events.at(-1)?.[1],
            "pending",
            "a superseded steer whose in-flight RPC rejected busy must end pending for redelivery",
          );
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
    "stops a reactivated swarm worker transcript follower on Stop so late transcript lines never leak",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "oni-antigravity-swarm-stop-",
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
            title: "Swarm stop test",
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
          content: "Work",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({ action: "add", name: "author", brief: "Work" }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Work" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 1." },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const { session, providerThread, events, send, startTurn, until, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Work" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        const turn1Events = yield* until((event) => event.type === "turn.terminal");
        const childThread = turn1Events.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Turn 2 reactivates the worker.
        yield* startTurn(2, false);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author." },
        });
        const turn2Start = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author."),
        );
        const turn2Row = turn2Start.find((event) => event.type === "provider_turn.updated");
        if (turn2Row?.type !== "provider_turn.updated") {
          return assert.fail("turn 2 must start");
        }
        const reactivated = turn2Start.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );

        // Stop Turn 2 and release the mock prompt so finalize completes.
        const interruptFiber = yield* session
          .interruptTurn({
            providerThread,
            providerTurnId: turn2Row.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* releaseSteer;
        yield* Fiber.join(interruptFiber);
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(events);

        // Transcript writes after Stop must NOT emit late child items.
        yield* writeTranscript([
          ...roundOneSteps,
          { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Late leak." },
        ]);
        yield* TestClock.adjust("5 seconds");
        const leaked = yield* Queue.clear(events);
        assert.lengthOf(
          leaked.filter(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) ||
              event.type === "subagent.updated",
          ),
          0,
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

  it.effect("captures a late closing reply written after a reactivated swarm worker parks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-swarm-late-reply-",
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
          title: "Swarm late reply",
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
      const roundOneSteps = [
        { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Round 1 completed.",
        },
      ];
      yield* writeTranscript(roundOneSteps);
      yield* writeMembers("mentions");

      const { session, providerThread, usage, send, startTurn, until, releaseSteer } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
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
        });
      const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);

      yield* startTurn(1, false);
      yield* TestClock.adjust("3 seconds");
      const turn1Events = yield* until((event) => event.type === "turn.terminal");
      const childThread = turn1Events.find((event) => event.type === "app_thread.created");
      const childThreadId =
        childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
      assert.isDefined(childThreadId);

      // Turn 2 reactivates the worker while transcript.jsonl still only contains Round 1.
      yield* startTurn(2, false);
      yield* writeMembers("working");
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_post_round2",
        kind: "other",
        title: "Run post_message",
        status: "completed",
        rawInput: { text: "@author round 2" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting on @author." },
      });
      const reactivatedEvents = yield* until((event) =>
        JSON.stringify(event).includes("Waiting on @author."),
      );

      // Worker parks BEFORE its Round 2 closing PLANNER_RESPONSE flushes to transcript.jsonl.
      // Round 1's unchanged PLANNER_RESPONSE must NOT suppress the trailing drain.
      yield* writeMembers("mentions");
      yield* send(usage);
      yield* releaseSteer;
      const parkedEvents = yield* until(
        (event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
          event.subagent.status === "idle",
      );
      assert.isTrue(yield* runKeepsIngesting);

      // Closing Round 2 reply lands after the reactivated worker parked at idle.
      yield* writeTranscript([
        ...roundOneSteps,
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Late Round 2 reply.",
        },
      ]);
      yield* TestClock.adjust("2 seconds");
      const trailingEvents = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Late Round 2 reply.",
      );
      const allTurn2Events = [...reactivatedEvents, ...parkedEvents, ...trailingEvents];
      assert.lengthOf(
        allTurn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        ),
        0,
      );

      let pending = true;
      let lastResult: string | null = null;
      for (let attempt = 0; attempt < 3 && pending; attempt += 1) {
        const batch = yield* until((event) => event.type === "subagent.updated");
        const updated = batch.findLast((event) => event.type === "subagent.updated");
        if (updated?.type === "subagent.updated") {
          lastResult = updated.subagent.result;
        }
        pending = yield* runKeepsIngesting;
      }
      assert.isFalse(pending);
      assert.equal(lastResult, "Late Round 2 reply.");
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

  it.effect("ends a continuation run whose replayed reply launched a subagent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // No records: nothing proves a child is at work, so none may hold a run open.
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "oni-antigravity-kids-",
      });
      const { usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_follow_up",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { TypeName: "research", Role: "Checker", Prompt: "Check it" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started a checker." },
      });
      yield* send(usage);
      assert.lengthOf(offers, 1, "the agent's own reply must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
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

  it.effect(
    "fails a post-settle reply immediately and cancels pending requests when the agent exits",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        yield* opened.throughPromptSettled;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial post-settle reply" },
        });
        yield* opened.runtimeDies;
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");

        const withQuestion = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* withQuestion.startTurn(1, false);
        yield* withQuestion.throughPromptSettled;
        const question = yield* withQuestion
          .requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "interaction_crash_1",
                kind: "other",
                title: "Which branch should I deploy?",
                status: "pending",
              },
              options: [
                { optionId: "main", name: "main", kind: "allow_once" },
                { optionId: "dev", name: "dev", kind: "allow_once" },
              ],
            },
            { requestId: "question-crash-1", method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* withQuestion.until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        yield* withQuestion.runtimeDies;
        const events = yield* withQuestion.throughTerminal;
        const questionTerminal = events.at(-1);
        assert.equal(
          questionTerminal?.type === "turn.terminal" && questionTerminal.status,
          "failed",
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "cancelled",
          ),
          "pending runtime request must be cancelled when the agent exits",
        );
        assert.deepEqual(yield* Fiber.join(question), { outcome: { outcome: "cancelled" } });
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

describe("AntigravityAdapterV2 Stop-hook continuations", () => {
  // agy ends a turn with a reply that has no tool call. A Stop hook that returns
  // `decision: "continue"` makes it think and reply again inside the same prompt, so the
  // reply written before the hook must stay visible once the run folds, as Claude's does.
  it.effect("keeps the reply written before a Stop-hook continuation as a final answer", () =>
    Effect.gen(function* () {
      const answer = "Here is the rewritten prompt: build a CLI that backs up photos nightly.";
      const continued = yield* Deferred.make<void>();
      const { startTurn, until } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
        initialToolCalls: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
          {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "The Stop hook asks me to check X first." },
          },
        ],
        afterInitialToolCalls: Deferred.await(continued),
      });
      yield* startTurn(1, false);
      const beforeHook = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed",
      );
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.succeed(continued, undefined);
      const run = [...beforeHook, ...(yield* until((event) => event.type === "turn.terminal"))];
      const replies = new Map<
        string,
        {
          readonly text: string;
          readonly phase: unknown;
          readonly completedAt: Array<number | undefined>;
          readonly updatedAt: Array<number>;
        }
      >();
      for (const event of run) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
          continue;
        }
        const { completedAt, updatedAt } = event.turnItem;
        const seen = replies.get(event.turnItem.id);
        replies.set(event.turnItem.id, {
          text: event.turnItem.text,
          phase: event.turnItem.phase,
          completedAt: [
            ...(seen?.completedAt ?? []),
            completedAt === null ? undefined : DateTime.toEpochMillis(completedAt),
          ],
          updatedAt: [...(seen?.updatedAt ?? []), DateTime.toEpochMillis(updatedAt)],
        });
      }
      const [preHook, postHook] = [...replies.values()];
      assert.equal(replies.size, 2);
      assert.equal(preHook?.text, answer);
      assert.equal(postHook?.text, "I'll render once the fetch finishes.");
      assert.equal(preHook?.phase, "final_answer");
      // Marking it the answer at turn end keeps the time it was written.
      const [closedAt, ...remarkedAt] = preHook!.completedAt.filter((at) => at !== undefined);
      assert.isAbove(remarkedAt.length, 0);
      assert.deepEqual(
        remarkedAt,
        remarkedAt.map(() => closedAt),
      );
      assert.equal(preHook!.updatedAt.at(-1), closedAt);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not promote short pre-reasoning narration to final_answer before a much longer reply",
    () =>
      Effect.gen(function* () {
        const narration = "I'm checking the updated render metrics before wrapping up.";
        const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
          {},
          undefined,
          undefined,
          {
            initialToolCalls: [
              { sessionUpdate: "agent_message_chunk", content: { type: "text", text: narration } },
              {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Preparing the full summary." },
              },
              {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "Audited every virtualized surface across the web app and replaced DOM-unmounting lists with plain flow layout. ",
                },
              },
            ],
          },
        );
        yield* startTurn(1, false);
        const run = yield* throughTerminal;
        const replies = new Map<string, { readonly text: string; readonly phase: unknown }>();
        for (const event of run) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
            continue;
          }
          replies.set(event.turnItem.id, {
            text: event.turnItem.text,
            phase: event.turnItem.phase,
          });
        }
        const [first] = [...replies.values()];
        assert.equal(replies.size, 2);
        assert.equal(first?.text, narration);
        assert.equal(first?.phase, undefined);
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

describe("AntigravityAdapterV2 failed edits", () => {
  // Frames as agy 1.5.21 sent them for an `edit_file` whose Target was not in the file.
  it.effect("keeps the tool's error on a failed file change", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
              content: [{ type: "content", content: { type: "text", text: error } }],
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the tool's error when the failed update resends no content", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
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
