import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  ProviderInstanceId,
  type OniError,
  type ProviderApprovalDecision,
  type ProviderSetupError,
  type ThreadId,
} from "@onicode/contracts";
import type { SelfInvocation } from "@onicode/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as CodeModeGrants from "@onicode/provider-core/server/CodeModeGrants";
import type * as McpProviderSessions from "@onicode/provider-core/server/McpProviderSessions";
import { randomUuidV4 } from "@onicode/provider-core/server/randomUuid";
import * as ProviderHost from "@onicode/provider-core/server/ProviderHost";
import { makeProviderFailure } from "@onicode/provider-core/server/failure";
import { CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS } from "@onicode/provider-core/server/runtimeInstructions";
import type { AntigravityAuth } from "../../provider/AntigravityAuth.ts";
import * as FeatureMetrics from "../../observability/FeatureMetrics.ts";
import type * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import {
  pushHooksNamed,
  pushHooksQuestion,
  type PullRequestPushTargetShape,
} from "../../mcp/toolkits/pullRequests/pushTarget.ts";
import type * as McpBridgeReadiness from "../../mcp/McpBridgeReadiness.ts";
import * as BunBinary from "../../codeMode/bunBinary.ts";
import { cachedSurfaceSignatures } from "../../codeMode/CodeModeDocs.ts";
import type { CodeModeThreadDirs } from "../../codeMode/CodeModeDirs.ts";
import {
  codeModeRoots,
  codeModeThreadDirs,
  legacyCodeModeThreadDirs,
} from "../../codeMode/codeModePaths.ts";
import type { HubExecControl } from "../../codeMode/HubExecControl.ts";
import type * as SkillDelivery from "../../skills/SkillDelivery.ts";
import {
  antigravityCodeModeSystemPrompt,
  antigravityRunCodePermission,
  claimsRunCode,
} from "./AntigravityCodeMode.ts";
import type * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { ensureOnicodePlugin, lazySchemasDir } from "../../provider/acp/AntigravityPluginMcp.ts";
import {
  antigravityAppendsSystemPrompt,
  antigravityDeniedCodeModeThreadDirs,
  antigravityOniMcpCall,
  antigravityModelOptions,
  antigravityPermissionDisposition,
  antigravityReadDisposition,
  antigravityReadPaths,
  antigravitySessionModeForPolicy,
  antigravityRuntimeModeForSessionMode,
  applyAntigravityAcpModelSelection,
  buildAntigravityPrompt,
  type AntigravityAcpRuntimeInput,
  waitForAntigravityProfileMcpServers,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenWorkState,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityExecutedModel,
  readAntigravityIdleHold,
  readAntigravityPendingCompaction,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
} from "../../provider/acp/AntigravityChildWork.ts";
import { readAntigravityClientTextFile } from "../../provider/acp/AntigravityClientFiles.ts";
import {
  performAntigravitySteerNow,
  readAntigravityLocalHttpPort,
  watchAntigravitySteerDelivery,
} from "../../provider/acp/AntigravitySteerControl.ts";
import {
  ANTIGRAVITY_CORRUPTED_MEDIA_CODE,
  isCorruptedMediaErrorText,
} from "../../provider/corruptedMedia.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import {
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravityChildToolSessionId,
  antigravitySwarmAddChildSessionId,
  antigravitySwarmAddModel,
  antigravityToolMayChangeOutlivingSubagents,
  antigravityToolOutlivesPrompt,
  antigravityCommandOutlivesPrompt,
  antigravitySubagentOutput,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  isAntigravityDaemonCommand,
  isAntigravityForwardedChildToolUpdate,
  isAntigravitySteerWaitingForInteractionError,
  makeAntigravityReadRepair,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import type * as ProviderAdapter from "@onicode/provider-core/server/ProviderAdapter";
import {
  acpDefaultPromptFailureClass,
  isAcceptedDecision,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
  type OnicodePermissionDecision,
} from "@onicode/provider-acp/server/adapter";
import {
  antigravityCommandSkills,
  sessionPluginViews,
  syncAntigravityPlugins,
} from "../../plugins/PluginViews.ts";

import {
  AntigravityProviderCapabilities,
  antigravityViewedIdlePolicy,
} from "../../provider/acp/AntigravityConfig.ts";
export { antigravityViewedIdlePolicy };

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const ANTIGRAVITY_PROVIDER = ProviderDriverKind.make("antigravity");
// Updates agy sends only once it works on a prompt, unlike session metadata.
const ANTIGRAVITY_PROMPT_ACTIVITY: ReadonlySet<string> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

/** Thread variables reach the driver here; `makeAntigravityAcpRuntime` never reads them. */
export type AntigravityAdapterRuntimeInput = Omit<
  AntigravityAcpRuntimeInput,
  "spawn" | "childProcessSpawner"
> & {
  readonly processEnvironment?: NodeJS.ProcessEnv;
  /** Onicode's skill view for the thread, passed to agy as `--add-dir`. */
  readonly addDirs?: ReadonlyArray<string>;
  readonly profileMcpLogFile?: string;
};

export interface AntigravityAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly selfInvocation: SelfInvocation;
  readonly makeRuntime: (
    input: AntigravityAdapterRuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError | ProviderSetupError,
    Scope.Scope
  >;
  readonly isRuntimeOutdated?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) => Effect.Effect<boolean>;
  readonly withProcess: AntigravityAuth["withProcess"];
  readonly defaultModel: Effect.Effect<string | undefined>;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly onSessionStarted?: (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd: string,
    session?: { readonly resumed: boolean },
  ) => Effect.Effect<void>;
  readonly onSessionEvent?: AcpAdapterFlavor["onSessionEvent"];
  readonly onQuotaExhausted?: (input: {
    readonly model?: string | undefined;
    readonly resetAt?: string | null | undefined;
  }) => Effect.Effect<void>;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly viewedIdlePolicy?: Parameters<typeof makeAcpAdapter>[0]["viewedIdlePolicy"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** The agent's GEMINI_HOME. Its session logs show turns that ended on an upstream error. */
  readonly profileDirectory?: string;
  /**
   * agy cancels every MCP elicitation unseen, so a direct `pull_request_create` asks about
   * the repository's push hooks on Onicode's own approval card, and the answer waits here.
   */
  readonly pushTarget?: Pick<PullRequestPushTargetShape, "resolve">;
  readonly gitCore?: Pick<GitVcsDriver.GitVcsDriver["Service"], "pushHooks">;
  readonly codeModeGrants?: CodeModeGrants.CodeModeGrants["Service"];
  /** Where the plugin process reports that it listed Onicode's tools. */
  readonly bridgeReadiness?: McpBridgeReadiness.McpBridgeReadiness["Service"];
  /** The credential a plugin-route process was spawned with outlives a re-issue until it restarts. */
  readonly mcpSessions?: McpProviderSessions.McpProviderSessions["Service"];
  readonly revokeProviderSession?: (providerSessionId: string) => Effect.Effect<void>;
  readonly hubExecControl?: Pick<HubExecControl["Service"], "hasForegroundExec" | "stopForeground">;
  /** `CodeModeDirs.forThread`: makes the docs, spill and media dirs before agy is told of them. */
  readonly codeModeThread?: (
    threadId: ThreadId,
    capabilities?: ReadonlySet<string>,
  ) => Effect.Effect<CodeModeThreadDirs, OniError>;
  /** Hands Onicode's skills to each agy process and hides the thread's switched-off ones. */
  readonly skillDelivery?: SkillDelivery.SkillDelivery["Service"];
  /** Shared Bun runtime used for the lightweight plugin MCP bridge when installed. */
  readonly bunRuntime?: BunBinary.BunRuntime["Service"];
}

/** agy reads profile plugins after the session starts; without Onicode's tools a turn is useless. */
const PLUGIN_LISTING_TIMEOUT = "20 seconds";

const claimsPullRequestCreate = (request: EffectAcpSchema.RequestPermissionRequest) =>
  antigravityOniMcpCall(request)?.tool === "pull_request_create";

/**
 * Below Full access a push runs the repository's hooks only once a person approves them. agy
 * never shows Onicode's elicitation, so the hooks go on the approval card for the call itself.
 */
const pushHooksPermission = Effect.fn("AntigravityAdapter.pushHooksPermission")(function* (
  input: Parameters<NonNullable<AcpAdapterFlavor["onicodePermission"]>>[0],
  services: {
    readonly pushTarget: Pick<PullRequestPushTargetShape, "resolve">;
    readonly gitCore: Pick<GitVcsDriver.GitVcsDriver["Service"], "pushHooks">;
    readonly codeModeGrants: CodeModeGrants.CodeModeGrants["Service"];
  },
) {
  const { threadId, policy, request } = input;
  // A call the policy refuses is refused, hooks or not.
  if (antigravityPermissionDisposition(policy, request) === "deny") return undefined;
  const head = antigravityOniMcpCall(request)?.args?.head;
  const target = yield* services.pushTarget
    .resolve({ threadId, ...(typeof head === "string" ? { head } : {}) })
    .pipe(Effect.option);
  // The call runs, and the tool reports why it cannot push.
  if (Option.isNone(target) || target.value.fullAccess) return undefined;
  const { cwd, branch } = target.value;
  const hooks = yield* services.gitCore.pushHooks(cwd).pipe(Effect.option);
  if (Option.isNone(hooks) || hooks.value === null) return undefined;
  const unapproved = { cwd, branch, ...hooks.value };
  const named = pushHooksNamed(cwd, unapproved);
  const digest = hooks.value.digest;
  return {
    _tag: "Ask" as const,
    card: { prompt: pushHooksQuestion(named, unapproved), pushHooks: named },
    onDecision: (decision: ProviderApprovalDecision) =>
      isAcceptedDecision(decision)
        ? services.codeModeGrants.putPushHooks({ threadId, cwd, digest })
        : Effect.void,
  };
});

function currentAntigravityModelId(
  setup: Pick<
    AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
    "configOptions" | "models"
  >,
): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const current = config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  return typeof current === "string" && current.trim().length > 0 ? current : undefined;
}

function legacyAntigravityFamily(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  model: string,
): string | undefined {
  if (configOptions == null) return undefined;
  return antigravityModelOptions(configOptions)
    .map((option) => option.value)
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

/**
 * Native subagent tools report no child session ids, so children stay read-only.
 * Only permission prompts carry the launch; NativeChildWorkQuery matches their ids by this text.
 */
const extractAntigravitySubagentUpdate: NonNullable<AcpAdapterFlavor["extractSubagentUpdate"]> = (
  toolCall,
) => {
  if (classifyAntigravitySubagentToolCall(toolCall) !== "subagent") {
    return undefined;
  }
  const status =
    toolCall.status === "failed" ? "failed" : toolCall.status === "pending" ? "pending" : "running";
  const launches = antigravitySubagentLaunches(toolCall.data.rawInput);
  const launch = launches === undefined ? undefined : describeAntigravitySubagentLaunches(launches);
  return {
    nativeTaskId: toolCall.toolCallId,
    prompt:
      launch?.prompt ??
      antigravitySubagentOutput(toolCall) ??
      toolCall.detail ??
      toolCall.title ??
      ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    title: launch?.title ?? ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
    model: antigravitySwarmAddModel(toolCall),
    status,
    childSessionId: antigravitySwarmAddChildSessionId(toolCall),
    result: status === "failed" ? (antigravitySubagentOutput(toolCall) ?? null) : null,
    // A finished launch leaves its children running beside the parent.
    ...(toolCall.status === "completed" ? { background: true } : {}),
  };
};

interface AntigravityFlavorServices {
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly host: ProviderHost.ProviderHost["Service"];
  readonly bunRuntime?: BunBinary.BunRuntime["Service"];
  readonly adapterScope?: Scope.Scope;
}

const ANTIGRAVITY_TRUSTED_APP_CONTEXT_KEYS: ReadonlySet<string> = new Set(["code_mode_surfaces"]);

/**
 * Dynamic per-capability context delivered via ACP turn `appContext` (Turn 1 + delta on change +
 * restated after compaction) so Antigravity's `sessionSystemPromptAppend` stays byte-stable across
 * capability toggles and sibling threads.
 */
const antigravityDynamicAppContext = (input: {
  readonly base?: ProviderAdapter.ProviderAdapterTurnInput["appContext"] | undefined;
  readonly capabilities?: ReadonlySet<string> | undefined;
}): ProviderAdapter.ProviderAdapterTurnInput["appContext"] => {
  const entries = (input.base ?? []).filter(
    (entry) => !ANTIGRAVITY_TRUSTED_APP_CONTEXT_KEYS.has(entry.key),
  );
  if (input.capabilities !== undefined && input.capabilities.has("code-mode")) {
    const surfaces = cachedSurfaceSignatures(input.capabilities);
    if (surfaces.length > 0) {
      entries.push({ key: "code_mode_surfaces", text: surfaces });
    }
  }
  return entries.length === 0 ? (input.base === undefined ? undefined : []) : entries;
};

export function makeAntigravityAcpAdapterFlavor(
  options: AntigravityAdapterOptions & AntigravityFlavorServices,
): AcpAdapterFlavor {
  const {
    profileDirectory,
    pushTarget,
    gitCore,
    codeModeGrants,
    mcpSessions,
    hubExecControl,
    skillDelivery,
  } = options;
  const pushHookServices =
    pushTarget === undefined || gitCore === undefined || codeModeGrants === undefined
      ? undefined
      : { pushTarget, gitCore, codeModeGrants };
  const claimsOnicodePermission = (request: EffectAcpSchema.RequestPermissionRequest) =>
    claimsRunCode(request) || (pushHookServices !== undefined && claimsPullRequestCreate(request));
  const claimsRead = (request: EffectAcpSchema.RequestPermissionRequest) =>
    request.subject?.type !== "command" &&
    request.toolCall.kind === "read" &&
    antigravityReadPaths(request).length > 0;
  /** Paths outside a thread's folders the person let agy read; they stay readable for the session. */
  const approvedReads = new Map<ThreadId, Set<string>>();
  /** Reads outside the thread's folders follow the runtime mode (deep2 decision 12); Plan asks. */
  const readsAnywhere = (policy: ProviderAdapter.ProviderAdapterRuntimePolicy) =>
    policy.interactionMode !== "plan" &&
    (policy.runtimeMode === "full-access" || policy.runtimeMode === "auto");
  const otherThreadsDirs = () => {
    const roots = codeModeRoots(options.host.paths.stateDir);
    return [roots.spills, roots.media, roots.mcpDocs];
  };
  const readPermission = Effect.fn("AntigravityAdapter.readPermission")(function* (input: {
    readonly threadId: ThreadId;
    readonly policy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly request: EffectAcpSchema.RequestPermissionRequest;
  }): Effect.fn.Return<OnicodePermissionDecision> {
    const { threadId, policy, request } = input;
    const readScope = {
      cwd: policy.cwd,
      threadId,
      readRoots: [
        ...antigravityClientFileRoots(policy.cwd, policy.workspace?.extraRoots ?? [], threadId),
        ...(approvedReads.get(threadId) ?? []),
      ],
      stateDir: options.host.paths.stateDir,
    };
    const inside = antigravityReadDisposition(request, readScope);
    if (inside === "deny") {
      // A typoed thread segment does not exist on disk; let read_file fail cleanly instead of
      // replying reject_once, which makes agy abort the whole turn and cancel parallel run_code.
      const candidates = antigravityDeniedCodeModeThreadDirs(
        request,
        readScope,
        readsAnywhere(policy),
        options.path,
      );
      if (candidates !== undefined) {
        const anyExists = yield* Effect.forEach(candidates, (dir) =>
          options.fileSystem.lstat(dir).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.succeed(!(error._tag === "PlatformError" && error.reason._tag === "NotFound")),
            ),
          ),
        ).pipe(Effect.map((flags) => flags.some(Boolean)));
        if (!anyExists) return { _tag: "Allow" };
      }
      return { _tag: "Deny" };
    }
    if (inside === "allow" || readsAnywhere(policy)) return { _tag: "Allow" };
    const named = antigravityReadPaths(request, policy.cwd);
    const paths = named.filter((path): path is string => path !== undefined);
    // A path Onicode can't resolve could be approved only by a name that isn't the file's.
    if (paths.length < named.length) return { _tag: "Deny" };
    return {
      _tag: "Ask",
      card: {
        prompt: `Let Antigravity read ${paths.length === 1 ? paths[0] : `${paths.length} files`} outside this thread's folders?`,
      },
      onDecision: (decision: ProviderApprovalDecision) =>
        Effect.sync(() => {
          if (!isAcceptedDecision(decision)) return;
          const approved = approvedReads.get(threadId) ?? new Set<string>();
          for (const path of paths) approved.add(path);
          approvedReads.set(threadId, approved);
        }),
    };
  });
  const rawRuntimes = new WeakMap<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    AcpSessionRuntime.AcpSessionRuntime["Service"]
  >();
  const runtimeLogFiles = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>();
  const runtimeHttpPorts = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], number>();
  const getRuntimeHttpPort = Effect.fn("AntigravityAdapter.getRuntimeHttpPort")(function* (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  ) {
    const cached = runtimeHttpPorts.get(runtime);
    if (cached !== undefined) return cached;
    const logFile = runtimeLogFiles.get(runtime);
    if (logFile === undefined) return undefined;
    const port = yield* readAntigravityLocalHttpPort(logFile);
    if (port !== undefined) runtimeHttpPorts.set(runtime, port);
    return port;
  });
  const contextWindowsByModel = new Map<string, number>();
  const activeModels = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], string>();
  let rememberedDefaultModel: string | undefined;
  const recordActiveModel = (
    target: AcpSessionRuntime.AcpSessionRuntime["Service"],
    modelId: string | undefined,
  ) => {
    if (modelId !== undefined && modelId.trim().length > 0) {
      activeModels.set(target, modelId);
    }
  };
  const antigravityClientFileRoots = (
    cwd: string | null,
    extraRoots: ReadonlyArray<string>,
    threadId: ThreadId,
  ) => {
    const threadDirs = codeModeThreadDirs(options.host.paths.stateDir, threadId);
    const legacyDirs = legacyCodeModeThreadDirs(options.host.paths.stateDir, threadId);
    return [
      ...(cwd === null ? [] : [cwd]),
      ...extraRoots,
      options.host.paths.attachmentsDir,
      // agy reads the schemas of the tools it listed lazily from here.
      ...(profileDirectory === undefined ? [] : [lazySchemasDir(options.path, profileDirectory)]),
      // Code mode's docs, this thread's spills and images, which run_code results name, and the
      // typings of the user's MCP servers its scripts call.
      codeModeRoots(options.host.paths.stateDir).docs,
      threadDirs.spills,
      threadDirs.media,
      threadDirs.mcpDocs,
      legacyDirs.spills,
      legacyDirs.media,
      legacyDirs.mcpDocs,
      // Onicode's skills: agy follows the view's links into the store, plugins and other
      // providers' folders, and reads the rest of each plugin from Onicode's copy in its profile.
      ...(skillDelivery === undefined ? [] : [skillDelivery.storeRoot, skillDelivery.viewsRoot]),
      ...(deliveredSkillDirs.get(threadId) ?? []),
      ...(profileDirectory === undefined
        ? []
        : [options.path.join(profileDirectory, "config", "plugins")]),
    ];
  };
  /** The folders of the skills each thread's view serves, which agy reads through it. */
  const deliveredSkillDirs = new Map<ThreadId, ReadonlyArray<string>>();
  /** The thread's skill view; agy reads it once, at spawn, and a change restarts the session. */
  const skillAddDirs = Effect.fn("AntigravityAdapter.skillAddDirs")(function* (threadId: ThreadId) {
    if (skillDelivery === undefined || mcpSessions === undefined) {
      return {
        addDirs: [] as ReadonlyArray<string>,
        deliveredSkills: [] as ReadonlyArray<SkillDelivery.AntigravityDeliveredSkill>,
      };
    }
    const tools = (yield* mcpSessions.read(threadId))?.tools;
    if (tools === undefined) {
      return {
        addDirs: [] as ReadonlyArray<string>,
        deliveredSkills: [] as ReadonlyArray<SkillDelivery.AntigravityDeliveredSkill>,
      };
    }
    // Plugin skills and commands come through the view too, so the thread's switches reach them.
    const commands = yield* antigravityCommandSkills(tools).pipe(
      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
      Effect.provideService(Path.Path, options.path),
    );
    const skills = [
      ...(tools.onicodeSkills ?? []).filter(
        (skill) => skill.nativeTo?.includes("antigravity") !== true,
      ),
      ...commands,
    ];
    deliveredSkillDirs.set(
      threadId,
      skills.map((skill) => skill.directory),
    );
    const view = yield* skillDelivery.antigravity({ skills, disabled: tools.disabledSkills }).pipe(
      Effect.catch((error) =>
        Effect.logError(`${error._tag}: Onicode's skills could not be prepared for Antigravity`, {
          threadId,
          error,
        }).pipe(Effect.as(undefined)),
      ),
    );
    return view === undefined
      ? {
          addDirs: [] as ReadonlyArray<string>,
          deliveredSkills: [] as ReadonlyArray<SkillDelivery.AntigravityDeliveredSkill>,
        }
      : {
          addDirs: view.addDirs,
          deliveredSkills: view.deliveredSkills,
        };
  });
  // A runtime without a thread credential (a helper or probe) gets no code-mode index.
  const buildSessionSystemPromptAppend = Effect.fnUntraced(function* (
    input: AcpAdapterRuntimeInput,
  ) {
    const codeModeThread = options.codeModeThread;
    if (codeModeThread === undefined || input.mcpCapabilities === undefined) {
      return CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS;
    }
    const dirs = yield* codeModeThread(input.threadId, input.mcpCapabilities).pipe(
      Effect.tapError((error) =>
        Effect.logError(
          `OniError ${error.code}: code mode's directories could not be made for Antigravity`,
          {
            threadId: input.threadId,
            error,
          },
        ),
      ),
      Effect.option,
    );
    return Option.isNone(dirs)
      ? CODE_MODE_PULL_REQUEST_LINKING_INSTRUCTIONS
      : antigravityCodeModeSystemPrompt(dirs.value.coreSignatures);
  });
  const sessionSystemPromptAppend = Effect.fn("AntigravityAdapter.sessionSystemPromptAppend")(
    function* (input: AcpAdapterRuntimeInput) {
      const append = yield* buildSessionSystemPromptAppend(input);
      yield* FeatureMetrics.sample(FeatureMetrics.contextBytes, FeatureMetrics.utf8Bytes(append), {
        provider: "antigravity",
        part: "system_append",
      });
      return append;
    },
  );
  const makeRuntime = Effect.fn("AntigravityAdapter.makeRuntime")(
    function* (input: AcpAdapterRuntimeInput) {
      const scope = yield* Scope.fork(yield* Effect.scope);
      // Approved reads last as long as this session.
      const approved = new Set<string>();
      approvedReads.set(input.threadId, approved);
      yield* Scope.addFinalizer(
        scope,
        Effect.sync(() => {
          if (approvedReads.get(input.threadId) === approved) approvedReads.delete(input.threadId);
        }),
      );
      const profileMcpLogFile =
        profileDirectory === undefined
          ? undefined
          : options.path.join(
              profileDirectory,
              "antigravity-acp",
              "log",
              `acp-server-oni-${yield* randomUuidV4}.log`,
            );
      if (profileMcpLogFile !== undefined) {
        // Registered before spawning agy so LIFO scope close stops the child before unlinking its log.
        yield* Scope.addFinalizer(
          scope,
          options.fileSystem.remove(profileMcpLogFile, { force: true }).pipe(Effect.ignore),
        );
      }
      let profileMcpChecked = false;
      let stopProfileMcpWait: Deferred.Deferred<void> | undefined;
      let startupCancelGeneration = 0;
      const promptStartupPermit = yield* Semaphore.make(1);
      const pluginRoute =
        profileDirectory === undefined
          ? undefined
          : { profileDirectory, generation: yield* randomUuidV4 };
      let pluginListed = pluginRoute === undefined || options.bridgeReadiness === undefined;
      // agy reads plugins when it starts: put this thread's copies in Onicode's profile first.
      if (profileDirectory !== undefined && options.mcpSessions !== undefined) {
        const session = yield* options.mcpSessions.read(input.threadId);
        // Every agy session of the instance shares the profile, so its copies carry no skills and
        // are the same for every thread; skills come through the thread's own view.
        yield* sessionPluginViews(session?.tools, "antigravity").pipe(
          Effect.flatMap((views) =>
            syncAntigravityPlugins({
              profileDirectory,
              views: views.map((view) => ({ id: view.plugin.id, view: view.dir, key: view.key })),
            }),
          ),
          Effect.provideService(FileSystem.FileSystem, options.fileSystem),
          Effect.provideService(Path.Path, options.path),
          Effect.catch((cause) =>
            Effect.logWarning("Could not put plugins in the Antigravity profile.", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
      if (pluginRoute !== undefined) {
        yield* ensureOnicodePlugin({
          profileDirectory: pluginRoute.profileDirectory,
          self: options.selfInvocation,
          ...(options.bunRuntime === undefined || options.host === undefined
            ? {}
            : {
                bun: options.bunRuntime,
                stateDir: options.host.paths.stateDir,
                sessionScope: scope,
                ...(options.adapterScope === undefined
                  ? {}
                  : { warmupScope: options.adapterScope }),
              }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, options.fileSystem),
          Effect.provideService(Path.Path, options.path),
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpTransportError({
                detail: "Could not write Onicode's plugin to the Antigravity profile.",
                cause,
              }),
          ),
        );
        const readiness = options.bridgeReadiness;
        if (readiness !== undefined) {
          yield* Scope.addFinalizer(
            scope,
            readiness.forget(input.threadId, pluginRoute.generation),
          );
        }
      }
      const skillView = yield* skillAddDirs(input.threadId);
      const runtime = yield* options
        .withProcess(
          Scope.close(scope, Exit.void),
          options.makeRuntime({
            ...input,
            ...(pluginRoute === undefined
              ? {}
              : {
                  // The plugin's bridge refuses to run without these, so no other agy process
                  // (sign-in, text generation) lists Onicode's tools twice.
                  processEnvironment: {
                    ...input.processEnvironment,
                    ONICODE_ACP_MCP_PLUGIN: "1",
                    ONICODE_ACP_MCP_GENERATION: pluginRoute.generation,
                  },
                }),
            ...(profileMcpLogFile === undefined ? {} : { profileMcpLogFile }),
            clientFileReads: true,
            sessionSystemPromptAppend: yield* sessionSystemPromptAppend(input),
            addDirs: skillView.addDirs,
            eagerMcpServers: ["onicode"],
          }),
        )
        .pipe(Effect.provideService(Scope.Scope, scope));
      if (
        pluginRoute !== undefined &&
        options.mcpSessions !== undefined &&
        input.mcpProviderSessionId !== undefined
      ) {
        yield* options.mcpSessions.pinCredentialToProcess(
          input.threadId,
          input.mcpProviderSessionId,
        );
      }
      // Repair keeps state across updates, so each runtime must have one session-update handler.
      const reads = makeAntigravityReadRepair();
      const plans = makeAntigravityUpdateStepsPlans();
      const expectedSkills = skillView.deliveredSkills;
      let verifiedDeliveredSkills = expectedSkills.length === 0;
      let startupDispatchComplete =
        (pluginRoute === undefined || options.bridgeReadiness === undefined) &&
        (profileDirectory === undefined || profileMcpLogFile === undefined);
      // Served reads are reported from the read handler, so they take turns with agent updates.
      const updates = yield* Semaphore.make(1);
      let startupActivity: Deferred.Deferred<void> | undefined;
      let projectUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
      const wrapped: typeof runtime = {
        ...runtime,
        handleReadTextFile: (handler) =>
          runtime.handleReadTextFile((request, context) =>
            handler(request, context).pipe(
              Effect.onExit((exit) => {
                const served = reads.attempted(request.path, Exit.isSuccess(exit));
                if (
                  served === undefined ||
                  projectUpdate === undefined ||
                  antigravityChildToolSessionId(served.toolCallId, served.sessionId) !== undefined
                ) {
                  return Effect.void;
                }
                return updates
                  .withPermit(
                    projectUpdate({
                      sessionId: served.sessionId,
                      update: {
                        sessionUpdate: "tool_call_update",
                        toolCallId: served.toolCallId,
                        status: "completed",
                      },
                    }),
                  )
                  .pipe(Effect.ignore);
              }),
            ),
          ),
        prompt: Effect.fn("AntigravityAdapter.prompt")(function* (
          payload: Parameters<typeof runtime.prompt>[0],
          promptOptions?: Parameters<typeof runtime.prompt>[1],
        ) {
          if (!startupDispatchComplete) {
            const enteredCancelGeneration = startupCancelGeneration;
            const started = yield* promptStartupPermit.withPermit(
              Effect.gen(function* () {
                const readiness = options.bridgeReadiness;
                const needsPluginWait =
                  !pluginListed && pluginRoute !== undefined && readiness !== undefined;
                const needsProfileMcpWait =
                  !profileMcpChecked &&
                  profileDirectory !== undefined &&
                  profileMcpLogFile !== undefined;
                if (needsPluginWait || needsProfileMcpWait) {
                  if (startupCancelGeneration !== enteredCancelGeneration) {
                    return { _tag: "Cancelled" as const };
                  }
                  if (needsPluginWait && pluginRoute !== undefined && readiness !== undefined) {
                    const stopped = yield* Deferred.make<void>();
                    stopProfileMcpWait = stopped;
                    if (startupCancelGeneration !== enteredCancelGeneration) {
                      stopProfileMcpWait = undefined;
                      return { _tag: "Cancelled" as const };
                    }
                    const listed = yield* readiness
                      .awaitListed(input.threadId, pluginRoute.generation, PLUGIN_LISTING_TIMEOUT)
                      .pipe(
                        Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(undefined))),
                        Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
                      );
                    if (listed === undefined) {
                      return { _tag: "Cancelled" as const };
                    }
                    if (!listed) {
                      return yield* new EffectAcpErrors.AcpTransportError({
                        method: "session/prompt",
                        detail: "Antigravity did not load Onicode's tools within 20 s.",
                        cause: null,
                      });
                    }
                    pluginListed = true;
                    const replaced =
                      options.mcpSessions === undefined
                        ? undefined
                        : yield* options.mcpSessions.rotationListed(input.threadId);
                    if (replaced !== undefined && options.revokeProviderSession !== undefined) {
                      yield* options.revokeProviderSession(replaced);
                    }
                  }
                  if (
                    needsProfileMcpWait &&
                    profileDirectory !== undefined &&
                    profileMcpLogFile !== undefined
                  ) {
                    if (startupCancelGeneration !== enteredCancelGeneration) {
                      return { _tag: "Cancelled" as const };
                    }
                    const stopped = yield* Deferred.make<void>();
                    stopProfileMcpWait = stopped;
                    if (startupCancelGeneration !== enteredCancelGeneration) {
                      stopProfileMcpWait = undefined;
                      return { _tag: "Cancelled" as const };
                    }
                    const profileReady = yield* waitForAntigravityProfileMcpServers(
                      profileDirectory,
                      profileMcpLogFile,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
                      Effect.provideService(Path.Path, options.path),
                      Effect.as(true),
                      Effect.raceFirst(Deferred.await(stopped).pipe(Effect.as(false))),
                      Effect.ensuring(Effect.sync(() => (stopProfileMcpWait = undefined))),
                    );
                    if (!profileReady) {
                      return { _tag: "Cancelled" as const };
                    }
                    profileMcpChecked = true;
                  }
                  if (startupCancelGeneration !== enteredCancelGeneration) {
                    return { _tag: "Cancelled" as const };
                  }
                }
                if (startupCancelGeneration !== enteredCancelGeneration) {
                  return { _tag: "Cancelled" as const };
                }
                if (promptOptions?.freshTurn !== false) {
                  reads.reset();
                }
                const dispatched = promptOptions?.dispatched ?? (yield* Deferred.make<void>());
                const innerOptions =
                  promptOptions?.dispatched === dispatched
                    ? promptOptions
                    : { ...promptOptions, dispatched };
                const first = startupDispatchComplete ? undefined : yield* Deferred.make<void>();
                startupActivity = first;
                const promptFiber = yield* runtime
                  .prompt(payload, innerOptions)
                  .pipe(Effect.forkChild({ startImmediately: true }));
                // agy takes concurrent prompts in any order, so a steer behind the first prompt
                // waits until agy works on it. Later prompts bypass the gate entirely.
                yield* Effect.raceFirst(
                  Deferred.await(dispatched).pipe(
                    Effect.andThen(first === undefined ? Effect.void : Deferred.await(first)),
                  ),
                  Fiber.await(promptFiber).pipe(Effect.asVoid),
                ).pipe(
                  Effect.onInterrupt(() => Fiber.interrupt(promptFiber)),
                  Effect.ensuring(Effect.sync(() => (startupActivity = undefined))),
                );
                if (yield* Deferred.isDone(dispatched)) {
                  startupDispatchComplete = true;
                }
                return { _tag: "Dispatched" as const, promptFiber };
              }),
            );
            if (started._tag === "Cancelled") {
              // Stop came before the prompt reached agy, so its cancel had nothing to target.
              if (promptOptions?.dispatched) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              return { stopReason: "cancelled" as const };
            }
            return yield* Fiber.join(started.promptFiber);
          }
          if (promptOptions?.freshTurn !== false) {
            reads.reset();
          }
          return yield* runtime.prompt(payload, promptOptions);
        }),
        cancel: Effect.suspend(() => {
          startupCancelGeneration += 1;
          return stopProfileMcpWait === undefined
            ? Effect.void
            : Deferred.succeed(stopProfileMcpWait, undefined);
        }).pipe(Effect.andThen(runtime.cancel)),
        handleSessionUpdate: (handler) => {
          projectUpdate = handler;
          return runtime.handleSessionUpdate((notification) => {
            // Read repair still tracks child file reads so their fs/read_text_file RPCs stay paired.
            const rawRepaired = reads.repair(notification);
            if (isAntigravityForwardedChildToolUpdate(rawRepaired)) return Effect.void;
            const started =
              startupActivity !== undefined &&
              ANTIGRAVITY_PROMPT_ACTIVITY.has(rawRepaired.update.sessionUpdate)
                ? Deferred.succeed(startupActivity, undefined)
                : Effect.void;
            const repaired = plans(rawRepaired);
            if (repaired === undefined) return started;
            const update = repaired.update;
            if (update.sessionUpdate === "config_option_update") {
              recordActiveModel(
                wrapped,
                currentAntigravityModelId({ configOptions: update.configOptions }),
              );
            } else if (update.sessionUpdate === "usage_update") {
              const modelId = activeModels.get(wrapped);
              if (
                modelId !== undefined &&
                typeof update.size === "number" &&
                Number.isSafeInteger(update.size) &&
                update.size > 0
              ) {
                contextWindowsByModel.set(modelId, update.size);
              }
            } else if (
              !verifiedDeliveredSkills &&
              update.sessionUpdate === "available_commands_update"
            ) {
              verifiedDeliveredSkills = true;
              const advertised = new Set(
                (update.availableCommands ?? []).map((command) => command.name.toLowerCase()),
              );
              const missing = expectedSkills.filter(
                (skill) =>
                  !advertised.has(skill.name.toLowerCase()) &&
                  !advertised.has(skill.slug.toLowerCase()),
              );
              if (missing.length > 0) {
                return started.pipe(
                  Effect.andThen(
                    Effect.logWarning(
                      "Antigravity session did not list all delivered Onicode skills.",
                      {
                        threadId: input.threadId,
                        deliveredCount: expectedSkills.length,
                        missingCount: missing.length,
                        missingSlugs: missing.map((skill) => skill.slug),
                      },
                    ),
                  ),
                  Effect.andThen(
                    FeatureMetrics.count(
                      FeatureMetrics.skillsMissingDelivered,
                      { provider: "antigravity" },
                      missing.length,
                    ),
                  ),
                  Effect.andThen(updates.withPermit(handler(repaired))),
                );
              }
            }
            return started.pipe(Effect.andThen(updates.withPermit(handler(repaired))));
          });
        },
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) => {
              recordActiveModel(wrapped, currentAntigravityModelId(started.sessionSetupResult));
              return (
                options.onSessionStarted?.(started, input.cwd, {
                  resumed:
                    input.resumeSessionId !== undefined &&
                    started.sessionId === input.resumeSessionId,
                }) ?? Effect.void
              );
            }),
          ),
        newSession: (activationOptions) =>
          runtime
            .newSession(activationOptions)
            .pipe(
              Effect.tap((started) =>
                Effect.sync(() =>
                  recordActiveModel(wrapped, currentAntigravityModelId(started.sessionSetupResult)),
                ),
              ),
            ),
        loadSession: (sessionId, activationOptions) =>
          runtime
            .loadSession(sessionId, activationOptions)
            .pipe(
              Effect.tap((started) =>
                Effect.sync(() =>
                  recordActiveModel(wrapped, currentAntigravityModelId(started.sessionSetupResult)),
                ),
              ),
            ),
        resumeSession: (sessionId, activationOptions) =>
          runtime
            .resumeSession(sessionId, activationOptions)
            .pipe(
              Effect.tap((started) =>
                Effect.sync(() =>
                  recordActiveModel(wrapped, currentAntigravityModelId(started.sessionSetupResult)),
                ),
              ),
            ),
        forkSession: (sessionId, activationOptions, meta) =>
          runtime
            .forkSession(sessionId, activationOptions, meta)
            .pipe(
              Effect.tap((started) =>
                Effect.sync(() =>
                  recordActiveModel(wrapped, currentAntigravityModelId(started.sessionSetupResult)),
                ),
              ),
            ),
        setModel: (model) =>
          runtime
            .setModel(model)
            .pipe(Effect.tap(() => Effect.sync(() => recordActiveModel(wrapped, model)))),
        setConfigOption: (configId, value, configOptions) =>
          runtime.setConfigOption(configId, value, configOptions).pipe(
            Effect.tap((response) =>
              Effect.sync(() => {
                const updated = currentAntigravityModelId({
                  configOptions: response.configOptions,
                });
                if (updated !== undefined) {
                  recordActiveModel(wrapped, updated);
                } else if (configId === "model" && typeof value === "string") {
                  recordActiveModel(wrapped, value);
                }
              }),
            ),
          ),
      };
      rawRuntimes.set(wrapped, runtime);
      if (profileMcpLogFile !== undefined) {
        runtimeLogFiles.set(wrapped, profileMcpLogFile);
      }
      return wrapped;
    },
    Effect.provideService(SecureRandom.SecureRandom, options.random),
    Effect.mapError((cause): EffectAcpErrors.AcpError =>
      cause._tag === "ProviderSetupError"
        ? new EffectAcpErrors.AcpTransportError({ detail: cause.detail, cause })
        : cause,
    ),
  );

  return {
    driver: ANTIGRAVITY_PROVIDER,
    runtimeHarness: "Antigravity",
    dynamicAppContext: ({ appContext, capabilities }) =>
      antigravityDynamicAppContext({ base: appContext, capabilities }),
    trustedAppContextKeys: ANTIGRAVITY_TRUSTED_APP_CONTEXT_KEYS,
    capabilities: {
      ...AntigravityProviderCapabilities,
      turns: {
        ...AntigravityProviderCapabilities.turns,
        supportsActiveSteering: true,
        ...(profileDirectory === undefined ? {} : { activeSteeringConfirmsRead: true }),
      },
    },
    supportsNativeGoals: options.supportsNativeGoals ?? Effect.succeed(false),
    // Agents that advertise HTTP MCP skip the stdio bridge process; others keep stdio.
    mcpOverHttp: true,
    // Onicode's tools come from the profile plugin, never the session: the route code mode needs.
    onicodeDelivery: Effect.succeed("plugin"),
    sessionCarriesPullRequestLinking: antigravityAppendsSystemPrompt,
    makeRuntime,
    buildAttachmentPrompt: ({ text, attachments, resolveAttachmentPath, promptCapabilities }) =>
      buildAntigravityPrompt({
        input: text,
        attachments,
        resolveAttachmentPath,
        promptCapabilities,
      }).pipe(
        Effect.map((blocks) => (text.trim() ? blocks.slice(1) : blocks)),
        Effect.provideService(FileSystem.FileSystem, options.fileSystem),
        Effect.provideService(Path.Path, options.path),
      ),
    // Loading history replays tool calls; resume avoids replay.
    preferSessionResume: true,
    // Keep antigravityViewedIdlePolicy + elevated-pressure release instead of a flat 30m idleTimeoutMs.
    // agy auto-resumes interrupted sessions during startup before session/resume attaches Onicode MCP;
    // cancelling before the restart continuation keeps MCP tools bound to the resumed turn.
    cancelResumedSessionBeforeRestartContinuation: true,
    appliesModelSelectionLive: true,
    ...(options.mcpSessions === undefined
      ? {}
      : {
          credentialRotation: {
            state: options.mcpSessions.rotationState,
            // A running script calls Onicode with the credential a restart would revoke.
            busy: (threadId: ThreadId) =>
              hubExecControl?.hasForegroundExec(threadId) ?? Effect.succeed(false),
          },
        }),
    ...(options.isRuntimeOutdated === undefined
      ? {}
      : {
          shouldRestartRuntimeBeforeTurn: (
            runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          ) =>
            options.isRuntimeOutdated?.(rawRuntimes.get(runtime) ?? runtime) ??
            Effect.succeed(false),
        }),
    subagentsIdleOnTurnCompletion: true,
    // A finished background command or timer wakes the agent with no prompt open: it streams a
    // reply and asks for permissions, and no prompt response ever ends that reply.
    enablePostSettleContinuation: true,
    deferFinalizeForBackgroundWork: true,
    wakeOnDetachedRequest: true,
    replyEndsWithUsageUpdate: true,
    isPersistentBackgroundTool: isAntigravityDaemonCommand,
    toolOutlivesPrompt: antigravityToolOutlivesPrompt,
    // agy sometimes loses the terminal update or wake for a background command, which would
    // hold the turn in Working forever. 30 minutes still leaves long commands room.
    postSettleCommandHold: {
      timeout: "30 minutes",
      isCommand: antigravityCommandOutlivesPrompt,
    },
    // session/cancel ends the agent's running commands, so only Stop sends it once the prompt
    // has ended. A message sent while a command runs leaves the command alone.
    preserveRuntimeOnSettledInterrupt: true,
    // Recycle agy on explicit Stop so an off-by-one/wedged prompt cannot poison later turns.
    restartRuntimeAfterInterrupt: true,
    // `agy acp` reads a prompt sent mid-turn as a steer; cancel-and-restart killed its subagents.
    // agy steers a running turn with the next prompt from 1.5.0, below the oldest it serves.
    steersWithPrompt: () => true,
    promptSteerBoundary: createAntigravityPromptSteerBoundary,
    isSteerBlockedByPendingRequestError: isAntigravitySteerWaitingForInteractionError,
    // Antigravity spawns child commands in its own process group, so background work dies with agy.
    backgroundTasksEndWithProcess: true,
    canReuseContextUsage: (previous, next) =>
      previous.instanceId === next.instanceId && previous.model === next.model,
    normalizeThreadLoadModelSelection: (selection) => {
      const { options: selectionOptions, ...rest } = selection;
      const loadOptions = selectionOptions?.filter((option) => option.id !== "thought_level");
      return { ...rest, ...(loadOptions?.length ? { options: loadOptions } : {}) };
    },
    ...(options.onSessionEvent === undefined ? {} : { onSessionEvent: options.onSessionEvent }),
    getModelContextWindow: (selection, session) => {
      if (selection.instanceId !== options.instanceId) return undefined;
      const configOptions = session.sessionSetupResult.configOptions;
      const modelId = (() => {
        if (selection.model !== ANTIGRAVITY_DEFAULT_MODEL) return selection.model;
        if (rememberedDefaultModel !== undefined && configOptions != null) {
          const available = antigravityModelOptions(configOptions);
          if (
            available.some((option) => option.value === rememberedDefaultModel) ||
            legacyAntigravityFamily(configOptions, rememberedDefaultModel) !== undefined
          ) {
            return rememberedDefaultModel;
          }
        }
        return currentAntigravityModelId(session.sessionSetupResult);
      })();
      if (modelId === undefined) return undefined;
      const direct = contextWindowsByModel.get(modelId);
      if (direct !== undefined) return direct;
      const family = legacyAntigravityFamily(configOptions, modelId);
      return family === undefined ? undefined : contextWindowsByModel.get(family);
    },
    applyModelSelection: Effect.fn("AntigravityAdapter.applyModelSelection")(function* ({
      runtime,
      modelSelection,
    }) {
      const defaultModel = yield* options.defaultModel;
      if (defaultModel !== undefined && defaultModel.trim().length > 0) {
        rememberedDefaultModel = defaultModel;
      }
      const resolved = yield* applyAntigravityAcpModelSelection({
        runtime,
        model:
          modelSelection.model === ANTIGRAVITY_DEFAULT_MODEL ? undefined : modelSelection.model,
        defaultModel,
        mapError: (cause) => cause,
      });
      recordActiveModel(runtime, resolved);
      return resolved;
    }),
    sessionModeForPolicy: antigravitySessionModeForPolicy,
    runtimeModeForSessionMode: antigravityRuntimeModeForSessionMode,
    clientFileSystem: {
      readTextFile: (request, policy, threadId) =>
        readAntigravityClientTextFile({
          fileSystem: options.fileSystem,
          path: options.path,
          cwd: policy.cwd,
          allowedRoots: antigravityClientFileRoots(
            policy.cwd,
            policy.workspace?.extraRoots ?? [],
            threadId,
          ),
          deniedRoots: otherThreadsDirs(),
          readAnywhere: readsAnywhere(policy),
          approved: [...(approvedReads.get(threadId) ?? [])],
          // A spill is one long JSON line; a line window would hand agy all of it.
          lineSliceRoots: [
            codeModeThreadDirs(options.host.paths.stateDir, threadId).spills,
            legacyCodeModeThreadDirs(options.host.paths.stateDir, threadId).spills,
          ],
          request,
        }),
    },
    promptFailure: (cause) => {
      const errorMessage = isAcpRequestError(cause)
        ? cause.errorMessage
        : cause instanceof Error
          ? cause.message
          : String(cause);
      if (isCorruptedMediaErrorText(errorMessage)) {
        return makeProviderFailure({
          cause,
          message:
            "Antigravity rejected corrupted or malformed media in this session. Send another message to continue in a fresh session with this thread's context.",
          code: ANTIGRAVITY_CORRUPTED_MEDIA_CODE,
          class: "provider_error",
          retryable: true,
        });
      }
      return makeProviderFailure({
        cause,
        ...(isAcpRequestError(cause)
          ? { message: cause.errorMessage, code: String(cause.code) }
          : {}),
        class: isAntigravitySignInRequiredError(cause)
          ? "permission_error"
          : acpDefaultPromptFailureClass(cause),
      });
    },
    permissionDisposition: (policy, request, { threadId }) =>
      antigravityPermissionDisposition(policy, request, {
        cwd: policy.cwd,
        threadId,
        readRoots: antigravityClientFileRoots(
          policy.cwd,
          policy.workspace?.extraRoots ?? [],
          threadId,
        ),
        stateDir: options.host.paths.stateDir,
      }),
    approvalOptions: antigravityApprovalOptions,
    approvalPresentation: antigravityApprovalPresentation,
    ownsRunCodeApproval: true,
    abortsTurnOnPermissionDeny: true,
    claimsPermission: (request: EffectAcpSchema.RequestPermissionRequest) =>
      claimsRead(request) || claimsOnicodePermission(request),
    // "Allow for this thread" would let every later push or script through unasked, and an
    // approved read covers only the paths it named.
    answerablePermissionOptions: (request: EffectAcpSchema.RequestPermissionRequest) =>
      claimsRead(request) || claimsOnicodePermission(request)
        ? request.options.filter((option) => option.kind !== "allow_always")
        : request.options,
    onicodePermission: (input) =>
      claimsRead(input.request)
        ? readPermission(input)
        : claimsRunCode(input.request)
          ? antigravityRunCodePermission(input)
          : pushHookServices === undefined
            ? Effect.undefined
            : pushHooksPermission(input, pushHookServices),
    onSteerNow: ({
      threadId,
      sessionId,
      runtime,
      turnStartStepIndex,
      getBackgroundState,
      cancelPromptAndResendPendingSteers,
    }) =>
      performAntigravitySteerNow({
        threadId,
        sessionId,
        profileDirectory,
        turnStartStepIndex,
        getHttpPort: getRuntimeHttpPort(runtime),
        getBackgroundState,
        ...(hubExecControl === undefined ? {} : { hubExecControl }),
        cancelPromptAndResendPendingSteers,
      }),
    extractPermissionQuestion: (request) => {
      const question = extractAntigravityUserInputQuestion(request);
      if (question === undefined) return undefined;
      return {
        question,
        respond: (answers) => makeAntigravityUserInputResponse(request, answers),
      };
    },
    extractElicitationForm: extractAntigravityElicitationForm,
    normalizeToolCall: normalizeAntigravityToolCall,
    extractSubagentUpdate: extractAntigravitySubagentUpdate,
    supportsImagePrompts: true,
    compactViaAdvertisedCommand: true,
    reportsCompactionAsUsageDrop: true,
    requiresSignIn: isAntigravitySignInRequiredError,
    checksVersionAtHandshake: true,
    // Antigravity can leave a prompt open without updates; long tools and approvals pause this.
    promptInactivityTimeout: "15 minutes",
    reportsPerTurnPromptUsage: true,
    geminiPromptUsage: true,
    ...(profileDirectory === undefined
      ? {}
      : {
          // Verify silent prompts shortly after usage_update closes a reply instead of waiting 15m.
          unsettledReplyVerifyGrace: "10 seconds",
          watchPromptOutcome: (() => {
            type AntigravityOutcomeCheck = Effect.Success<
              ReturnType<typeof watchAntigravityPromptOutcome>
            >;
            // Preserve the inner check identity so `AntigravityTurnOutcome`'s `promptBaselines`
            // WeakMap still finds the original baseline when `turnStart` is passed back on steers.
            const innerChecks = new WeakMap<object, AntigravityOutcomeCheck>();
            return (sessionId, turnStart, model) =>
              watchAntigravityPromptOutcome(
                profileDirectory,
                sessionId,
                turnStart === undefined ? undefined : (innerChecks.get(turnStart) ?? turnStart),
              ).pipe(
                Effect.map((check) => {
                  const wrapped: AntigravityOutcomeCheck = (result, checkOptions) =>
                    check(result, checkOptions).pipe(
                      Effect.tap((outcome) =>
                        outcome !== undefined &&
                        outcome !== "completed" &&
                        outcome.failure.class === "usage_limit" &&
                        outcome.failure.limitKind === "quota" &&
                        options.onQuotaExhausted !== undefined
                          ? options
                              .onQuotaExhausted({
                                model,
                                resetAt: outcome.failure.resetAt ?? undefined,
                              })
                              .pipe(Effect.ignore)
                          : Effect.void,
                      ),
                    );
                  innerChecks.set(wrapped, check);
                  return wrapped;
                }),
              );
          })(),
          watchPromptSteerDelivery: ({ sessionId, isContinuationTurn }) =>
            watchAntigravitySteerDelivery({
              profileDirectory,
              sessionId,
              isContinuationTurn,
            }),
          subagentsOutlivingPrompt: ({
            sessionId,
            nativeTaskIds,
            childSessionIds,
            parkedChildrenOnly,
            parkedTaskIds,
          }) =>
            readAntigravityChildrenWorkState({
              profileDirectory,
              rootSessionId: sessionId,
              toolCallIds: nativeTaskIds,
              ...(childSessionIds === undefined ? {} : { childSessionIds }),
              ...(parkedChildrenOnly === undefined ? {} : { parkedChildrenOnly }),
              ...(parkedTaskIds === undefined ? {} : { parkedTaskIds }),
            }),
          toolMayChangeOutlivingSubagents: antigravityToolMayChangeOutlivingSubagents,
          outlivingSubagentsAtWork: ({ sessionId }) =>
            readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: sessionId }),
          readSubagentTranscript: ({
            sessionId,
            nativeTaskId,
            childSessionId,
            launch,
            siblings,
            finalize,
          }) =>
            readAntigravitySubagentTranscript({
              profileDirectory,
              rootSessionId: sessionId,
              nativeTaskId,
              childSessionId,
              launch,
              siblings,
              finalize,
            }),
          hasPendingReply: (sessionId: string, betweenSteps?: boolean) =>
            readAntigravityPendingReply({
              profileDirectory,
              sessionId,
              betweenSteps,
            }).pipe(Effect.orElseSucceed(() => undefined)),
          readPendingCompaction: (sessionId: string) =>
            readAntigravityPendingCompaction({
              profileDirectory,
              sessionId,
            }),
          holdsIdleRelease: (sessionId: string, agentStartedAt: number) =>
            readAntigravityIdleHold({
              profileDirectory,
              sessionId,
              runtimeStartedAt: agentStartedAt,
              maxAgeMillis: 15 * 60 * 1000,
            }),
          readPromptBackgroundActivity: (sessionId: string, agentStartedAt: number) =>
            readAntigravityPromptBackgroundActivity({
              profileDirectory,
              rootSessionId: sessionId,
              agentStartedAt,
            }),
          executedModel: (sessionId: string) =>
            readAntigravityExecutedModel({ profileDirectory, sessionId }),
        }),
    onRunCodeItemSettled: (status) =>
      FeatureMetrics.count(FeatureMetrics.codeModeItemStatus, {
        provider: "antigravity",
        status,
      }),
  };
}

export const makeAntigravityAdapter = Effect.fn("makeAntigravityAdapter")(function* (
  options: AntigravityAdapterOptions,
) {
  const bunRuntime =
    options.bunRuntime ?? Option.getOrUndefined(yield* Effect.serviceOption(BunBinary.BunRuntime));
  const adapterScope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope));
  const services: AntigravityFlavorServices = {
    random: yield* SecureRandom.SecureRandom,
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    host: yield* ProviderHost.ProviderHost,
    ...(bunRuntime === undefined ? {} : { bunRuntime }),
    ...(adapterScope === undefined ? {} : { adapterScope }),
  };
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeAntigravityAcpAdapterFlavor({ ...options, ...services }),
    selfInvocation: options.selfInvocation,
    viewedIdlePolicy: options.viewedIdlePolicy ?? antigravityViewedIdlePolicy,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
  });
});
