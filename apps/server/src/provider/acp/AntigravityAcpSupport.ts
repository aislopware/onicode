import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AntigravityAuthMethod,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderInteractionMode,
  type ProviderSendTurnInput,
  RUN_CODE_TOOL_NAME,
  type RuntimeMode,
  type ThreadId,
} from "@onicode/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as HostProcess from "@onicode/shared/HostProcess";

import {
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "@onicode/provider-acp/server/AcpSessionRuntime";
import {
  acpCanonicalPathForContainment,
  acpPathIsWithinRoot,
  acpPermissionDisposition,
  unknownRecord,
  type AcpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@onicode/provider-acp/server/clientPolicy";
import type { AcpSessionModeState } from "@onicode/provider-acp/server/runtimeModel";
import { ONICODE_PLUGIN_SERVER_NAME } from "@onicode/provider-core/server/mcpSession";
import { IMAGE_SIGNATURE_BYTES, imageMimeTypeFromBytes } from "@onicode/shared/image";
import {
  ONICODE_MCP_TOOL_NAMES,
  ONICODE_READ_ONLY_MCP_TOOL_NAMES,
} from "@onicode/shared/oniMcpToolPresentation";
import packageJson from "../../../package.json" with { type: "json" };
import { codeModeRoots, codeModeThreadDirs } from "../../codeMode/codeModePaths.ts";
import { TOOL_CALL, TOOL_SEARCH } from "../../mcp/McpToolExposure.ts";
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";
import { PLUGIN_MCP_RELEASE } from "./AntigravityPluginMcp.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "cancelBehavior"
  | "clientCapabilities"
  | "clientInfo"
  | "onStderr"
  | "resumeMethod"
  | "sessionMeta"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Serve `fs/read_text_file` from Onicode instead of the agent's native reader. */
  readonly clientFileReads?: boolean;
  readonly clientCapabilities?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientCapabilities"];
  /** Conversational sessions only; helpers and probes leave the system prompt untouched. */
  readonly sessionSystemPromptAppend?: string;
  readonly authMethod?: AntigravityAuthMethod;
}

function parseAntigravityVersion(version: string | null | undefined) {
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;
// `agy acp` 1.5.0 steers a running turn with the next prompt; the 1.4 harness queues it.
const PROMPT_STEERING_RELEASE = [1, 5, 0] as const;
// `agy acp` 1.5.22 accepts HTTP MCP servers even though it does not advertise mcpCapabilities.http.
const UNADVERTISED_HTTP_MCP_RELEASE = [1, 5, 22] as const;

export const antigravitySteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
};

export const antigravityAcceptsUnadvertisedHttpMcp = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareVersions(parsed, UNADVERTISED_HTTP_MCP_RELEASE) >= 0;
};

/** Whether this release serves Onicode's tools from a profile plugin; an unknown version does not. */
export const antigravityServesPluginMcp = (version: string | null) => {
  const parsed = parseAntigravityVersion(version);
  return parsed !== undefined && compareVersions(parsed, PLUGIN_MCP_RELEASE) >= 0;
};

/** Whether a runtime that reported its version serves Onicode, not only allowlisted editors. */
export const antigravityServesOnicode = (version: string) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareVersions(parsed, OPEN_MODEL_ACCESS_RELEASE) >= 0;
};

export const antigravityAppendsSystemPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const extension = initializeResult.agentCapabilities?._meta?.antigravity;
  return (
    Predicate.isObject(extension) &&
    Predicate.isObject(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
};

export function antigravitySessionMeta(
  initializeResult: EffectAcpSchema.InitializeResponse,
  systemPromptAppend?: string,
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  return systemPromptAppend !== undefined && antigravityAppendsSystemPrompt(initializeResult)
    ? { antigravity: { systemPrompt: { append: systemPromptAppend } } }
    : undefined;
}

export function antigravityAcpRuntimeProcessOwnership(
  processGroupPlatform: NodeJS.Platform,
): Pick<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "ownDescendantProcessGroups" | "ownDetachedProcessGroup" | "processGroupPlatform"
> {
  return {
    ownDescendantProcessGroups:
      processGroupPlatform === "linux" || processGroupPlatform === "darwin",
    ownDetachedProcessGroup: true,
    processGroupPlatform,
  };
}

export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  SecureRandom.SecureRandom | Scope.Scope
> {
  const processGroupPlatform = input.processGroupPlatform ?? (yield* HostProcess.Platform);
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      authMethodId: input.authMethod ?? "oauth-personal",
      authenticateEagerly: true,
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      // agy 1.5.22+ advertises no mcpCapabilities but accepts the user's HTTP MCP servers.
      acceptsUnadvertisedHttpMcp: antigravityAcceptsUnadvertisedHttpMcp,
      clientInfo: { name: "onicode", title: "Onicode", version: packageJson.version },
      sessionMeta: (initializeResult) =>
        antigravitySessionMeta(initializeResult, input.sessionSystemPromptAppend),
      clientCapabilities: {
        ...input.clientCapabilities,
        // Advertising writes swaps the agent's diff edits for whole-file client_edit_file.
        fs: {
          readTextFile: input.clientFileReads === true,
          writeTextFile: false,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
      ...antigravityAcpRuntimeProcessOwnership(processGroupPlatform),
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

function antigravityPermissionMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "accept-edits";
    case "auto":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/** Plan is agy's own mode; Onicode also refuses Plan's writes itself. */
export function antigravitySessionModeForPolicy(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}): string {
  return policy.interactionMode === "plan" ? "plan" : antigravityPermissionMode(policy.runtimeMode);
}

/**
 * agy rejects `yolo` and any mode its session does not offer (`auto` without native Auto). Those
 * stay in `default`, where it asks before acting and Onicode answers from the live runtime
 * policy, so permission changes apply on the next turn without a restart.
 */
export function antigravitySessionMode(
  modeId: string,
  modeState: AcpSessionModeState | undefined,
): string {
  if (modeId === "yolo") return "default";
  return modeState?.availableModes.some((mode) => mode.id === modeId) === true ? modeId : "default";
}

// Only calls that name Onicode's server: before agy 1.5.8 "Running <tool>" names no server, so another
// MCP server's tool of the same name would pass. The plugin route's server is `onicode_onicode`.
const ANTIGRAVITY_ONI_MCP_TITLE = /^Run mcp_onicode_(?:onicode_)?(?<tool>[A-Za-z0-9_]+)\??$/;

/** Onicode's server as agy names it: the session route's entry, or the plugin's `<plugin>_<server>`. */
const ONICODE_AGY_SERVER_NAMES: ReadonlySet<string> = new Set([
  "onicode",
  ONICODE_PLUGIN_SERVER_NAME,
]);

// call_mcp_tool is the one call whose rawInput names a server and tool; in every other call
// rawInput is the tool's own arguments.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

// The Onicode tool a call runs: tool_call runs the tool it names.
function antigravityOniTool(
  tool: string,
  toolArgs: Record<string, unknown> | undefined,
): string | undefined {
  if (ONICODE_MCP_TOOL_NAMES.has(tool) || tool === TOOL_SEARCH) return tool;
  if (tool !== TOOL_CALL) return undefined;
  const target = typeof toolArgs?.name === "string" ? toolArgs.name.trim() : "";
  // run_code is never a tool_call target: agy's `auto` would allow it as an Onicode call unasked.
  return target !== TOOL_CALL &&
    target !== TOOL_SEARCH &&
    target !== RUN_CODE_TOOL_NAME &&
    ONICODE_MCP_TOOL_NAMES.has(target)
    ? target
    : undefined;
}

// The arguments the Onicode tool itself gets: tool_call passes on its `arguments`.
function antigravityOniToolArguments(
  tool: string,
  toolArgs: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return tool === TOOL_CALL ? unknownRecord(toolArgs?.arguments) : toolArgs;
}

/** The Onicode tool a permission request would run, and the arguments that tool gets. */
export function antigravityOniMcpCall(
  request: EffectAcpSchema.RequestPermissionRequest,
): { readonly tool: string; readonly args: Record<string, unknown> | undefined } | undefined {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    if (
      typeof rawInput?.ServerName !== "string" ||
      !ONICODE_AGY_SERVER_NAMES.has(rawInput.ServerName) ||
      rawInput.ToolName !== proxiedTool
    ) {
      return undefined;
    }
    const toolArgs = unknownRecord(rawInput.Arguments);
    const tool = antigravityOniTool(proxiedTool, toolArgs);
    return tool === undefined
      ? undefined
      : { tool, args: antigravityOniToolArguments(proxiedTool, toolArgs) };
  }
  if (typeof rawInput?.CommandLine === "string") return undefined;
  const named = ANTIGRAVITY_ONI_MCP_TITLE.exec(title)?.groups?.tool;
  if (named === undefined) return undefined;
  const tool = antigravityOniTool(named, rawInput);
  return tool === undefined
    ? undefined
    : { tool, args: antigravityOniToolArguments(named, rawInput) };
}

function antigravityOniMcpTool(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  return antigravityOniMcpCall(request)?.tool;
}

/** Where an agy read request may reach without asking, and whose code-mode files are its own. */
export interface AntigravityReadScope {
  readonly threadId: ThreadId;
  readonly readRoots: ReadonlyArray<string>;
  readonly stateDir: string;
}

/** Every path a read request names: its locations and agy's `rawInput.Path`, canonical. */
export function antigravityReadPaths(request: EffectAcpSchema.RequestPermissionRequest) {
  const named = [
    ...(request.toolCall.locations ?? []).map((location) => location.path),
    unknownRecord(request.toolCall.rawInput)?.Path,
  ].filter((path): path is string => typeof path === "string" && path.length > 0);
  return named.map((path) => acpCanonicalPathForContainment(path));
}

export function antigravityReadDisposition(
  request: EffectAcpSchema.RequestPermissionRequest,
  scope: AntigravityReadScope,
): AcpPermissionDisposition | undefined {
  const paths = antigravityReadPaths(request);
  if (paths.length === 0) return undefined;
  // Canonicalizing also normalizes the separators these joins use.
  const canonical = (paths: ReadonlyArray<string>) =>
    paths.map((path) => acpCanonicalPathForContainment(path)).filter((path) => path !== undefined);
  // Code mode's per-thread directories; one thread never reads another's.
  const roots = codeModeRoots(scope.stateDir);
  const own = codeModeThreadDirs(scope.stateDir, scope.threadId);
  const anyThreads = canonical([roots.spills, roots.media, roots.mcpDocs]);
  const ownThread = canonical([own.spills, own.media, own.mcpDocs]);
  const anotherThreads = (path: string) =>
    anyThreads.some((dir) => acpPathIsWithinRoot(path, dir)) &&
    !ownThread.some((dir) => acpPathIsWithinRoot(path, dir));
  if (paths.some((path) => path !== undefined && anotherThreads(path))) return "deny";
  const readRoots = canonical(scope.readRoots);
  return paths.every(
    (path) => path !== undefined && readRoots.some((root) => acpPathIsWithinRoot(path, root)),
  )
    ? "allow"
    : undefined;
}

export function antigravityPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
  readScope?: AntigravityReadScope,
): AcpPermissionDisposition {
  // In Auto agy reads without asking, so the client file system's roots are the real boundary.
  const read =
    readScope !== undefined && request.toolCall.kind === "read"
      ? antigravityReadDisposition(request, readScope)
      : undefined;
  if (read !== undefined) return read;
  const oniTool = antigravityOniMcpTool(request);
  // Read-only sandboxes such as Plan mode still run Onicode's read-only tools, as Claude does, and
  // tool_search, which deferred ones need to be found.
  if (
    oniTool !== undefined &&
    (oniTool === TOOL_SEARCH || ONICODE_READ_ONLY_MCP_TOOL_NAMES.includes(oniTool)) &&
    unknownRecord(policy.sandboxPolicy)?.type === "readOnly"
  ) {
    return "allow";
  }
  const disposition = acpPermissionDisposition(policy, request);
  if (disposition === "deny") return "deny";
  // Onicode authorizes its own MCP server, so Auto and Auto-accept edits run it unasked, as Claude does.
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    oniTool !== undefined
  ) {
    return "allow";
  }
  // agy's Auto has already reviewed what it sends; the user decides unless the sandbox forbids it.
  return policy.runtimeMode === "auto" ? "ask" : disposition;
}

/** The runtime mode an Antigravity session mode grants; the inverse of `antigravityPermissionMode`. */
export function antigravityRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "yolo":
      return "full-access";
    case "accept-edits":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
      return "approval-required";
    default:
      return undefined;
  }
}

export function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find((option) => option.id === "model");
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Runtime 1.4 reports thinking as its own option; 1.3 encoded it in the model ID. */
export function antigravityThinkingConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  const option = configOptions?.find((candidate) => candidate.category === "thought_level");
  return option?.type === "select" ? option : undefined;
}

/**
 * Runtime 1.4 lists `gemini-3.8-flash` where 1.3 listed `gemini-3.8-flash-high`. The agent
 * still accepts the old IDs, so pass them through; the current model may have no thinking option.
 */
function legacyAntigravityFamily(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  model: string,
) {
  return antigravityModelOptions(configOptions)
    .map((option) => option.value)
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  const modelConfig = input.configOptions.find((option) => option.id === "model");
  const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) return input.model;
  const options = antigravityModelOptions(input.configOptions);
  return input.defaultModel &&
    (options.some((option) => option.value === input.defaultModel) ||
      legacyAntigravityFamily(input.configOptions, input.defaultModel) !== undefined)
    ? input.defaultModel
    : current;
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setModel" | "setConfigOption"
    >;
    readonly model: string | null | undefined;
    readonly defaultModel?: string | undefined;
    // Background work such as titles uses the account default instead of failing.
    readonly fallbackToDefault?: boolean;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find((option) => option.id === "model");
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      defaultModel: input.defaultModel,
    });
    const explicit = Boolean(input.model) && input.model !== ANTIGRAVITY_DEFAULT_MODEL;
    if (resolved === undefined || (!explicit && resolved === current)) return current;
    const options = antigravityModelOptions(configOptions);
    const legacyFamily = options.some((option) => option.value === resolved)
      ? undefined
      : legacyAntigravityFamily(configOptions, resolved);
    if (legacyFamily !== undefined) {
      yield* input.runtime
        .setConfigOption("model", resolved, { allowUnlistedValue: true })
        .pipe(Effect.mapError(input.mapError));
      return legacyFamily;
    }
    if (!options.some((option) => option.value === resolved)) {
      if (input.fallbackToDefault === true && input.model) {
        return yield* applyAntigravityAcpModelSelection({ ...input, model: undefined });
      }
      return yield* Effect.fail(
        input.mapError(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Antigravity model '${resolved}' is unavailable for this Google account. Select an available model.`,
          ),
        ),
      );
    }
    yield* input.runtime.setModel(resolved).pipe(Effect.mapError(input.mapError));
    return resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);

// The shared sniffer knows no BMP; its two-byte signature counts only with the declared type.
const antigravityImageMimeType = (bytes: Uint8Array, declaredMimeType: string) =>
  imageMimeTypeFromBytes(bytes) ??
  (declaredMimeType === "image/bmp" && bytes[0] === 0x42 && bytes[1] === 0x4d ? "image/bmp" : "");

const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly resolveAttachmentPath: (
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) => string | null;
  readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
}): Effect.fn.Return<
  ReadonlyArray<EffectAcpSchema.ContentBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  const text = input.input?.trim();
  if (text) blocks.push({ type: "text", text });
  let totalBytes = 0;

  for (const attachment of input.attachments ?? []) {
    const isPastedText =
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text";
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const unreadable = () =>
      EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    const info = yield* fileSystem.stat(attachmentPath).pipe(Effect.mapError(unreadable));
    if (info.type !== "File") return yield* unreadable();
    const declaredMimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    // The bytes decide inline or path-only: a mislabelled image stays in the session.
    const mimeType =
      attachment.type === "image" && input.promptCapabilities?.image === true
        ? antigravityImageMimeType(
            yield* fileSystem.stream(attachmentPath, { bytesToRead: IMAGE_SIGNATURE_BYTES }).pipe(
              Stream.runCollect,
              Effect.map((chunks) => Buffer.concat(chunks)),
              Effect.mapError(unreadable),
            ),
            declaredMimeType,
          )
        : declaredMimeType;
    const image = attachment.type === "image" && IMAGE_MIME_TYPES.has(mimeType);
    const audio = attachment.type === "file" && AUDIO_MIME_TYPES.has(mimeType);
    const pdf = attachment.type === "file" && mimeType === "application/pdf";
    const textFile =
      attachment.type === "file" &&
      (mimeType.startsWith("text/") ||
        TEXT_MIME_TYPES.has(mimeType) ||
        TEXT_FILE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase()));
    // The text already carries the path; keep folded pastes lazy so agents can search without embedding the whole file.
    const isPathOnly =
      (attachment.type === "image" && (!image || input.promptCapabilities?.image !== true)) ||
      (attachment.type === "file" &&
        (isPastedText ||
          (audio
            ? input.promptCapabilities?.audio !== true
            : !(pdf || textFile) || input.promptCapabilities?.embeddedContext !== true)));
    if (isPathOnly) continue;
    const size = Number(info.size);
    const limit = image
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : audio
        ? ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES
        : pdf
          ? MAX_TOTAL_ATTACHMENT_BYTES
          : ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
    if (
      attachment.type === "file" &&
      (size > limit || totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES)
    ) {
      continue;
    }
    totalBytes += size;
    if (size > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Image '${attachment.name}' is too large. Antigravity accepts images up to 10 MiB and 50 MiB of native attachments per message.`,
      );
    }
    const uri = yield* path.toFileUrl(attachmentPath).pipe(
      Effect.map((url) => url.href),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(`Invalid attachment '${attachment.name}'.`),
      ),
    );
    if (pdf) {
      blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType, size });
      continue;
    }
    const bytes = yield* fileSystem.stream(attachmentPath, { bytesToRead: limit + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.mapError(unreadable),
    );
    totalBytes += bytes.length - size;
    if (bytes.length > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${attachment.name}' changed while being read and is too large.`,
      );
    }
    if (image) {
      blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else if (audio) {
      blocks.push({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else {
      const encoding =
        bytes[0] === 0xff && bytes[1] === 0xfe
          ? "UTF-16LE"
          : bytes[0] === 0xfe && bytes[1] === 0xff
            ? "UTF-16BE"
            : "UTF-8";
      const decoded = Option.liftThrowable((data: Uint8Array) =>
        new TextDecoder(encoding, { fatal: true }).decode(data),
      )(bytes);
      // Other encodings and binary data stay path-only so the agent reads them with its own tools.
      if (Option.isNone(decoded) || decoded.value.includes("\0")) {
        totalBytes -= bytes.length;
        continue;
      }
      blocks.push({ type: "resource", resource: { uri, mimeType, text: decoded.value } });
    }
  }
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});

const decodeAntigravityMcpConfig = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      mcpServers: Schema.Record(
        Schema.String,
        Schema.Struct({ disabled: Schema.optional(Schema.Boolean) }),
      ),
    }),
  ),
);

/**
 * agy loads `config/mcp_config.json` servers after the session starts, so a prompt sent right away
 * misses their tools, and delegated tasks start a new agy process every turn. agy rewrites
 * `antigravity-acp/mcp/<server>/` once a server lists its tools; a broken server costs the cap.
 */
export const waitForAntigravityProfileMcpServers = Effect.fn("waitForAntigravityProfileMcpServers")(
  function* (profileDirectory: string, spawnedAt: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* fs
      .readFileString(path.join(profileDirectory, "config", "mcp_config.json"))
      .pipe(Effect.flatMap(decodeAntigravityMcpConfig), Effect.option);
    if (Option.isNone(config)) return;
    const names = Object.entries(config.value.mcpServers)
      .filter(([, server]) => server.disabled !== true)
      .map(([name]) => name);
    // Filesystems with 1-second mtime granularity truncate same-second writes below `spawnedAt`.
    const spawnedAtSecond = Math.floor(spawnedAt / 1000) * 1000;
    const loaded = (name: string) =>
      fs.stat(path.join(profileDirectory, "antigravity-acp", "mcp", name)).pipe(
        Effect.map((info) =>
          Option.exists(info.mtime, (mtime) => mtime.getTime() >= spawnedAtSecond),
        ),
        Effect.orElseSucceed(() => false),
      );
    yield* Effect.forEach(names, loaded).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("100 millis"),
        while: (ready) => !ready.every(Boolean),
      }),
      Effect.timeoutOption("5 seconds"),
    );
  },
);
