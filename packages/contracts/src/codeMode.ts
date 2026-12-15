import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, RunId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { MemorySavedRef } from "./memory.ts";

export const ExecId = TrimmedNonEmptyString.pipe(Schema.brand("ExecId"));
export type ExecId = typeof ExecId.Type;

export const OniErrorCode = Schema.Literals([
  "not_found",
  "invalid_arguments",
  "permission_denied",
  "conflict",
  "rate_limited",
  "unavailable",
  "result_too_large",
  "call_limit",
  "upstream_error",
  "internal",
]);
export type OniErrorCode = typeof OniErrorCode.Type;

/**
 * The reasons this server knows. Producers type against it; the wire field is a plain string,
 * so a newer server's reason never breaks an older client or peer. Literals are never removed:
 * old records and peers still carry the ones scripts on Bun no longer produce (manifest, grant,
 * taint, fetch, package, memory and CPU caps, breakers, saved state).
 */
export const OniErrorReason = Schema.Literals([
  // permission_denied
  "approval_required",
  "declined",
  "direct_only",
  "op_not_in_manifest",
  /** The op exists but this thread does not offer it. */
  "hidden_in_thread",
  "read_only_step",
  "plan_write_unapproved",
  "outside_roots",
  "server_internal_path",
  "protected_path",
  "read_only_root",
  "other_thread_path",
  "denied_by_rule",
  "push_target_unresolved",
  "push_hooks_unapproved",
  "mode_changed",
  "fetch_blocked_address",
  "fetch_scheme",
  "fetch_own_server",
  // invalid_arguments
  /** The script does not parse; the line and column are in `data`. */
  "compile_error",
  "type_error",
  "manifest_rejected",
  "decode_failed",
  "binary_file",
  "package_needs_node",
  "package_too_large",
  "dynamic_import",
  // not_found
  "spill_purged",
  "device_not_open",
  "window_not_found",
  "app_not_running",
  "exec_not_found",
  "state_evicted",
  "not_recorded",
  // conflict
  "retry_in_flight",
  "edit_mismatch",
  "state_changed",
  "app_not_launched",
  "scheduled_exec_running",
  // unavailable
  /** The run outlived its deadline and its process tree was killed. */
  "exec_deadline",
  /** The user or the agent stopped the run and its process tree was killed. */
  "stopped",
  "memory_queue_timeout",
  "peer_too_old",
  "code_mode_off",
  "code_mode_withdrawn",
  "cpu_limit",
  "memory_limit",
  "deadlock",
  "device_unreachable",
  "driver_restarted",
  "driver_tool_missing",
  "screen_locked",
  "sign_in_required",
  "upstream_timeout",
  "upstream_unreachable",
  /** Every background slot of the thread or environment is taken. */
  "background_full",
  "package_unavailable",
  /** No script runtime: install failed (`data.detail`) or the platform has none (`data.platform`). */
  "runtime_unavailable",
  // result_too_large
  "spilled",
  "image_too_large",
  // call_limit
  "call_cap",
  "breaker_identical",
  "breaker_write_failures",
  // upstream_error
  "unsupported_input_request",
  // internal
  "io_failed",
  "manifest_mismatch",
  /** The script's process exited without a result. */
  "worker_crashed",
  "script_threw",
  /** The script ended its process with a nonzero code. */
  "script_exited",
  // UI surfaces, browser (3.2): locator engine and obu data mode
  "LOCATOR_NOT_FOUND",
  "LOCATOR_AMBIGUOUS",
  "NOT_ACTIONABLE",
  "ASSERTION_FAILED",
  "tab_not_found",
  "human_control",
  "host_authorization",
  "browser_closed",
  "obu_too_old",
  "panel_cdp_restricted",
  "node_unstable",
  "bad_locator",
  "unsupported_action",
  "unsupported_argument",
]);
export type OniErrorReason = typeof OniErrorReason.Type;

/**
 * What a script sees when an op or the run fails. Encodes as the plain wire struct (no `_tag`);
 * in an Effect error channel it is a yieldable error. Surface extras go in `data`.
 */
export class OniError extends Schema.Error<OniError>("OniError")({
  code: OniErrorCode,
  message: Schema.String,
  reason: Schema.optional(Schema.String),
  tool: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Unknown),
}) {}

export const oniError = (
  code: OniErrorCode,
  message: string,
  extra?: {
    readonly reason?: OniErrorReason | (string & {});
    readonly tool?: string;
    readonly hint?: string;
    readonly data?: unknown;
  },
): OniError =>
  new OniError({
    code,
    message,
    ...(extra?.reason === undefined ? {} : { reason: extra.reason }),
    ...(extra?.tool === undefined ? {} : { tool: extra.tool }),
    ...(extra?.hint === undefined ? {} : { hint: extra.hint }),
    ...(extra?.data === undefined ? {} : { data: extra.data }),
  });

export const ImageRef = Schema.Struct({
  id: Schema.String,
  mimeType: Schema.String,
  width: NonNegativeInt,
  height: NonNegativeInt,
  bytes: NonNegativeInt,
  sha256: Schema.String,
});
export type ImageRef = typeof ImageRef.Type;

export const OpAccess = Schema.Literals(["read", "write", "plan_safe"]);
export type OpAccess = typeof OpAccess.Type;

export const CodeModeDisposition = Schema.Literals(["allow", "ask", "deny"]);
export type CodeModeDisposition = typeof CodeModeDisposition.Type;

export const CodeModeManifestEntry = Schema.Struct({
  op: Schema.String,
  tool: Schema.String,
  access: OpAccess,
  disposition: CodeModeDisposition,
  cwd: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.String),
  server: Schema.optional(Schema.String),
});
export type CodeModeManifestEntry = typeof CodeModeManifestEntry.Type;

/**
 * An entry as a card carries it. `access` and `disposition` are plain strings on the wire, so a
 * value a newer server adds never breaks an older client's decode of the whole item.
 */
export const CodeModeCardEntry = Schema.Struct({
  ...CodeModeManifestEntry.fields,
  access: Schema.String,
  disposition: Schema.String,
});
export type CodeModeCardEntry = typeof CodeModeCardEntry.Type;

export const CodeModeCardDeclaration = Schema.Struct({ name: Schema.String, execId: ExecId });
export type CodeModeCardDeclaration = typeof CodeModeCardDeclaration.Type;

export const CodeModePackage = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  integrity: Schema.String,
});
export type CodeModePackage = typeof CodeModePackage.Type;

export const CodeModeCard = Schema.Struct({
  script: Schema.String,
  /** Not read any more; servers still send `[]` because released clients require it. */
  manifest: Schema.optional(Schema.Array(CodeModeCardEntry)),
  manifestTruncated: Schema.optional(Schema.Boolean),
  /** Runs past this turn; the prompt says so for older clients. */
  background: Schema.optional(Schema.Literal(true)),
  /** Saved values and declarations the script read from earlier execs; no longer produced. */
  hydrated: Schema.optional(
    Schema.Struct({
      from: Schema.optional(ExecId),
      /** `from`'s place among the thread's scripts that saved state, so the card reads "from #n". */
      fromOrdinal: Schema.optional(PositiveInt),
      names: Schema.Array(Schema.String),
      declarations: Schema.Array(CodeModeCardDeclaration),
    }),
  ),
  packages: Schema.optional(Schema.Array(CodeModePackage)),
  /** Set when the script reads untrusted content and then publishes. */
  taint: Schema.optional(
    Schema.Struct({ sources: Schema.Array(Schema.String), sinks: Schema.Array(Schema.String) }),
  ),
  /** The servers the card's `acceptForSession` option allows, for a client to name in its language. */
  offerServers: Schema.optional(Schema.Array(Schema.String)),
});
export type CodeModeCard = typeof CodeModeCard.Type;

/** What a thread's scripts saved. Served empty now that scripts keep no state; old clients read it. */
export const ThreadScriptState = Schema.Struct({
  values: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      type: Schema.String,
      size: NonNegativeInt,
      exec: ExecId,
      pinned: Schema.Boolean,
    }),
  ),
  declarations: Schema.Array(Schema.Struct({ name: Schema.String, exec: ExecId })),
  packages: Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })),
  totalBytes: NonNegativeInt,
  /** MCP servers the user let this thread's scripts call without asking; revoke through `/mcp`'s action. */
  allowedServers: Schema.optional(Schema.Array(Schema.String)),
});
export type ThreadScriptState = typeof ThreadScriptState.Type;

export class ThreadScriptStateError extends Schema.TaggedError<ThreadScriptStateError>()(
  "ThreadScriptStateError",
  { message: Schema.String, cause: Schema.optionalKey(Schema.Defect()) },
) {}

export const RUN_CODE_TOOL_NAME = "run_code";

/** Flat, so Gemini accepts the schema. */
export const RunCodeInput = Schema.Struct({
  code: Schema.String.annotate({ description: "The TypeScript to run." }),
  title: Schema.optional(Schema.String).annotate({
    description:
      "Optional short 2-6 word label for what this script does (shown in live status while running).",
  }),
  background: Schema.optional(Schema.Boolean).annotate({
    description:
      "Answer `[running · <execId> · background]` at once and run on; the result arrives as a new message when the script ends.",
  }),
});
export type RunCodeInput = typeof RunCodeInput.Type;

/**
 * One structured action a `run_code` script performs, extracted either statically from AST
 * (before/after running) or observed live as `CodeModeInterpreter.gate()` executes an op.
 * `kind` and `verb` are plain strings on the wire so newer servers never break older clients.
 */
export const CodeModeScriptAction = Schema.Struct({
  /** Category: oni_op | browser | device | computer | mcp | shell | fetch | fs | image */
  kind: Schema.String,
  /** Op or callee identifier, e.g. "oni.pullRequests.read", "browser.goto", "mcp.linear.list_issues", "Bun.$" */
  op: Schema.String,
  /** Mapped Onicode MCP tool id when kind === "oni_op", e.g. "pull_request_read" */
  tool: Schema.optional(Schema.String),
  /** MCP server name when kind === "mcp" */
  server: Schema.optional(Schema.String),
  /** Short human-safe target detail: host, app name, shell program, file basename, mcp tool name, locator text */
  target: Schema.optional(Schema.String),
  /** Pull request / MR number when kind === "oni_op" targets a specific PR/MR */
  pullRequestNumber: Schema.optional(PositiveInt),
  /** Change request short label when known from URL (e.g. "MR" for GitLab merge requests). */
  changeRequestKind: Schema.optional(Schema.Literals(["PR", "MR"])),
  /** Sub-action verb for UI surfaces, fs, or media: e.g. "navigate", "click", "fill", "screenshot", "read", "write" */
  verb: Schema.optional(Schema.String),
});
export type CodeModeScriptAction = typeof CodeModeScriptAction.Type;

/** Server-derived static summary of a `run_code` script (explicit title + AST actions + comment fallback). */
export const CodeModeScriptSummary = Schema.Struct({
  /** Explicit author-provided title (input.title / input.toolSummary), or leading comment fallback. */
  title: Schema.optional(Schema.String),
  /** True when `title` came from explicit input (`title` / `toolSummary`), false when from a comment. */
  explicitTitle: Schema.optional(Schema.Boolean),
  /** Short hash of `code` used to correlate parallel `run_code` calls on providers without `toolUseId`. */
  codeHash: Schema.optional(Schema.String),
  /** Ordered deduplicated notable actions extracted from AST (capped). */
  actions: Schema.Array(CodeModeScriptAction),
  /** Total matched call sites before deduplication/capping. */
  totalActions: NonNegativeInt,
});
export type CodeModeScriptSummary = typeof CodeModeScriptSummary.Type;

/** Ephemeral live progress emitted as a running `run_code` script executes ops through the gate. */
export const CodeModeLiveProgress = Schema.Struct({
  execId: ExecId,
  runId: RunId,
  /** Provider native toolUseId when known (e.g. Claude `_meta["claudecode/toolUseId"]`), or `exec:<execId>`. */
  toolUseId: Schema.optional(Schema.String),
  /** Short hash of the script source for disambiguating parallel calls when `toolUseId` is absent. */
  codeHash: Schema.optional(Schema.String),
  /** 1-based gate call sequence inside this script. */
  seq: NonNegativeInt,
  /** Currently executing (or last executed) structured action. */
  action: CodeModeScriptAction,
  /** True while waiting on an async wait op (`oni.threads.wait`, `oni.exec.wait`, etc.) or user input. */
  waiting: Schema.optional(Schema.Boolean),
  /** "running" while executing an op, "idle" between gate calls, "cleared" once the exec ends. */
  phase: Schema.Literals(["running", "idle", "cleared"]),
});
export type CodeModeLiveProgress = typeof CodeModeLiveProgress.Type;

const decodeRunCodeFields = Schema.decodeUnknownEffect(RunCodeInput);

/** Models send `null` for a field they mean to leave out. */
export const decodeRunCodeInput = (input: unknown) =>
  decodeRunCodeFields(
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null))
      : input,
  );

export const RunCodeImage = Schema.Struct({
  type: Schema.Literal("image"),
  mimeType: Schema.String,
  attachmentId: Schema.String,
  name: Schema.String,
  sizeBytes: NonNegativeInt,
  /** Only when the image went on the wire inline. */
  data: Schema.optional(Schema.String),
});
export type RunCodeImage = typeof RunCodeImage.Type;

export const ExecJournalRow = Schema.Struct({
  seq: NonNegativeInt,
  op: Schema.String,
  outcome: Schema.Union([Schema.Literal("ok"), OniErrorCode]),
  ms: NonNegativeInt,
});
export type ExecJournalRow = typeof ExecJournalRow.Type;

export const ExecJournal = Schema.Struct({
  execId: ExecId,
  rows: Schema.Array(ExecJournalRow),
  text: Schema.String,
});
export type ExecJournal = typeof ExecJournal.Type;

export const RunCodeSpill = Schema.Struct({
  path: Schema.String,
  bytes: NonNegativeInt,
  format: Schema.Literals(["json", "jsonl"]),
});
export type RunCodeSpill = typeof RunCodeSpill.Type;

export const RunCodeState = Schema.Struct({
  hydrated: Schema.Record(Schema.String, ExecId),
  saved: Schema.Array(Schema.String),
  notPersisted: Schema.Record(Schema.String, Schema.String),
  conflicts: Schema.optional(Schema.Array(Schema.String)),
  failedAt: Schema.optional(Schema.Struct({ line: NonNegativeInt, col: NonNegativeInt })),
});
export type RunCodeState = typeof RunCodeState.Type;

/** The upstream call a script detached to wait on: its server asked the user for input. */
export const RunCodeWaitingOn = Schema.Struct({ server: Schema.String, tool: Schema.String });
export type RunCodeWaitingOn = typeof RunCodeWaitingOn.Type;

/**
 * The MCP App of the script's last call to an app tool, with that call's arguments and result for
 * the app view. `oniMcpApp` is an `McpAppReference`, under the key a direct call's item output
 * uses, which the projection's inline-output match finds.
 */
export const RunCodeMcpApp = Schema.Struct({
  oniMcpApp: Schema.Unknown,
  arguments: Schema.optional(Schema.Unknown),
  result: Schema.optional(Schema.Unknown),
});
export type RunCodeMcpApp = typeof RunCodeMcpApp.Type;

export const RunCodeDelegatedEffect = Schema.Struct({
  taskId: Schema.String,
  childThreadId: Schema.optional(Schema.String),
  mode: Schema.optional(Schema.String),
});
export type RunCodeDelegatedEffect = typeof RunCodeDelegatedEffect.Type;

export const RunCodeThreadReadEffect = Schema.Struct({
  threadId: Schema.String,
  title: Schema.optional(Schema.String),
  link: Schema.optional(Schema.String),
});
export type RunCodeThreadReadEffect = typeof RunCodeThreadReadEffect.Type;

export const RunCodePrOutcomeEffect = Schema.Struct({
  op: Schema.String,
  created: Schema.optional(Schema.Boolean),
  state: Schema.optional(Schema.String),
});
export type RunCodePrOutcomeEffect = typeof RunCodePrOutcomeEffect.Type;

/**
 * Structured side-effects recorded by the Code Mode interpreter as ops succeed inside a script,
 * so UI projection and attachment tracking never rely solely on what the script happened to return.
 */
export const RunCodeEffects = Schema.Struct({
  delegated: Schema.optional(Schema.Array(RunCodeDelegatedEffect)),
  /** True when the script's only gate ops were `oni.tasks.delegate` calls with no other output. */
  onlyDelegation: Schema.optional(Schema.Literal(true)),
  /** Every `oni.html.render` page produced by the script, in call order. */
  htmlRenders: Schema.optional(Schema.Array(Schema.Unknown)),
  /** Last `oni.threads.read` / `readAndAcknowledge` target with title/link for clickable rows. */
  threadRead: Schema.optional(RunCodeThreadReadEffect),
  /** Last PR mutation outcome (`create`/`update`/`merge`) so `created: false` shows Linked PR. */
  prOutcome: Schema.optional(RunCodePrOutcomeEffect),
});
export type RunCodeEffects = typeof RunCodeEffects.Type;

export const RunCodeEnvelope = Schema.Struct({
  ok: Schema.Boolean,
  execId: ExecId,
  text: Schema.optional(Schema.String),
  error: Schema.optional(OniError),
  images: Schema.optional(Schema.Array(RunCodeImage)),
  journal: Schema.optional(ExecJournal),
  spilled: Schema.optional(RunCodeSpill),
  /** A foreground script that kept running in the background: past its deadline, or on `waitingOn`. */
  detached: Schema.optional(Schema.Literal(true)),
  /** With `detached`: the script waits for the user's answer to this server's question. */
  waitingOn: Schema.optional(RunCodeWaitingOn),
  /** With `detached`: the script has not started; its approval card is still unanswered. */
  awaitingApproval: Schema.optional(Schema.Literal(true)),
  /** Set for a background launch. */
  status: Schema.optional(Schema.Literals(["running", "queued"])),
  /** No longer produced: each script is a fresh process. Kept so old records decode. */
  state: Schema.optional(RunCodeState),
  /** No longer produced. Kept so old records decode. */
  packages: Schema.optional(
    Schema.Array(Schema.Struct({ name: Schema.String, version: Schema.String })),
  ),
  /** Memory notes the script saved or changed, for the transcript's Undo. */
  memory: Schema.optional(Schema.Array(MemorySavedRef)),
  /** The script returned a value: it ends the text before the note lines, raw if a string. */
  returned: Schema.optional(Schema.Literal(true)),
  mcpApp: Schema.optional(RunCodeMcpApp),
  effects: Schema.optional(RunCodeEffects),
});
export type RunCodeEnvelope = typeof RunCodeEnvelope.Type;

/**
 * Where a `run_code` result carries its encoded envelope, beside the plain text the model reads.
 * Turn items keep a copy without `text`, which their content blocks already hold.
 */
export const RUN_CODE_META_KEY = "io.onicode/runCode";

/** Header statuses of a script that ran, or still runs, without failing. */
const RUN_CODE_OK_STATUSES: ReadonlySet<string> = new Set(["ok", "running", "queued"]);
const RUN_CODE_HEADER = /^\[([^\]\n]{1,512})\](?:\n|$)/;
const RUN_CODE_DURATION = /^(\d+(?:\.\d+)?) s$/;
const RUN_CODE_WAITING_ON = "waiting on ";
/** The header flag of a detach whose script still waits for the user to approve it. */
export const RUN_CODE_AWAITING_APPROVAL_FLAG = "waiting on approval";

export interface RunCodeHeader {
  /** `ok`, `running`, `queued`, or how it failed: `exit 1`, `timed out`, `stopped`, `error`… */
  readonly status: string;
  readonly durationMs?: number | undefined;
  readonly execId: ExecId;
  /** `background`, `detached`, `waiting on <server>.<tool>`, `waiting on approval`. */
  readonly flags?: ReadonlyArray<string> | undefined;
}

/** The first line of a `run_code` result: `[ok · 0.14 s · exec-… · detached]`. */
export const formatRunCodeHeader = (header: RunCodeHeader): string =>
  `[${[
    header.status,
    ...(header.durationMs === undefined
      ? []
      : [`${(Math.max(0, header.durationMs) / 1000).toFixed(2)} s`]),
    header.execId,
    ...(header.flags ?? []),
  ].join(" · ")}]`;

/** The short lines after a result's value or error: `Images: …`, `Memory saved: …`, a spill. */
export const RUN_CODE_NOTE_LINE = /^(?:Images|Memory saved|Spilled reply(?: \([^)\n]*\))?): /;

export const waitingOnFlag = (waitingOn: RunCodeWaitingOn) =>
  `${RUN_CODE_WAITING_ON}${waitingOn.server}.${waitingOn.tool}`;

/** The header at the start of a `run_code` result's text, when it has one. */
export const parseRunCodeHeader = (text: string): RunCodeHeader | undefined => {
  const match = RUN_CODE_HEADER.exec(text);
  if (match === null) return undefined;
  const parts = match[1]!.split(" · ");
  const at = parts.findIndex((part) => part.startsWith("exec-") && part.trim() === part);
  if (at < 1 || at > 2) return undefined;
  const duration = at === 2 ? RUN_CODE_DURATION.exec(parts[1]!) : undefined;
  if (duration === null) return undefined;
  const flags = parts.slice(at + 1);
  return {
    status: parts[0]!,
    ...(duration === undefined ? {} : { durationMs: Math.round(Number(duration[1]) * 1000) }),
    execId: ExecId.make(parts[at]!),
    ...(flags.length === 0 ? {} : { flags }),
  };
};

/**
 * What a client can rebuild of the envelope from the text alone, where a provider kept no
 * `_meta`: enough to show the result, whether it failed, and which exec it was.
 */
export const runCodeEnvelopeFromText = (text: string): RunCodeEnvelope | undefined => {
  const header = parseRunCodeHeader(text);
  if (header === undefined) return undefined;
  const flags = header.flags ?? [];
  const waiting = flags.find(
    (flag) => flag.startsWith(RUN_CODE_WAITING_ON) && flag !== RUN_CODE_AWAITING_APPROVAL_FLAG,
  );
  const dot = waiting?.indexOf(".", RUN_CODE_WAITING_ON.length) ?? -1;
  return {
    ok: RUN_CODE_OK_STATUSES.has(header.status),
    execId: header.execId,
    text,
    ...(flags.includes("background") && (header.status === "running" || header.status === "queued")
      ? { status: header.status }
      : {}),
    ...(flags.includes("detached") ? { detached: true as const } : {}),
    ...(flags.includes(RUN_CODE_AWAITING_APPROVAL_FLAG) ? { awaitingApproval: true as const } : {}),
    ...(waiting === undefined || dot === -1
      ? {}
      : {
          waitingOn: {
            server: waiting.slice(RUN_CODE_WAITING_ON.length, dot),
            tool: waiting.slice(dot + 1),
          },
        }),
  };
};

export const ExecStatusKind = Schema.Literals([
  "queued",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
]);
export type ExecStatusKind = typeof ExecStatusKind.Type;

/** What `oni.exec.status` and `oni.exec.wait` return. */
export const ExecStatus = Schema.Struct({
  execId: ExecId,
  status: ExecStatusKind,
  callCount: NonNegativeInt,
  startedAt: NonNegativeInt,
  endedAt: Schema.optional(NonNegativeInt),
  result: Schema.optional(RunCodeEnvelope),
});
export type ExecStatus = typeof ExecStatus.Type;
