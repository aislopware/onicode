import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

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
 * so a newer server's reason never breaks an older client or peer.
 */
export const OniErrorReason = Schema.Literals([
  // permission_denied
  "approval_required",
  "direct_only",
  "op_not_in_manifest",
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
  // invalid_arguments
  "compile_error",
  "type_error",
  "manifest_rejected",
  "decode_failed",
  "binary_file",
  // not_found
  "spill_purged",
  "device_not_open",
  "window_not_found",
  "app_not_running",
  // conflict
  "retry_in_flight",
  "edit_mismatch",
  "state_changed",
  "app_not_launched",
  // unavailable
  "exec_deadline",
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
  // result_too_large
  "spilled",
  "image_too_large",
  // call_limit
  "call_cap",
  "breaker_identical",
  "breaker_write_failures",
  // internal
  "manifest_mismatch",
  "worker_crashed",
  "script_threw",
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

export const CodeModeCard = Schema.Struct({
  script: Schema.String,
  manifest: Schema.Array(CodeModeManifestEntry),
  manifestTruncated: Schema.optional(Schema.Boolean),
});
export type CodeModeCard = typeof CodeModeCard.Type;

export const RUN_CODE_TOOL_NAME = "run_code";

/** Flat, so Gemini accepts the schema. */
export const RunCodeInput = Schema.Struct({
  code: Schema.String,
});
export type RunCodeInput = typeof RunCodeInput.Type;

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

export const RunCodeEnvelope = Schema.Struct({
  ok: Schema.Boolean,
  execId: ExecId,
  text: Schema.optional(Schema.String),
  error: Schema.optional(OniError),
  images: Schema.optional(Schema.Array(RunCodeImage)),
  journal: Schema.optional(ExecJournal),
  spilled: Schema.optional(RunCodeSpill),
});
export type RunCodeEnvelope = typeof RunCodeEnvelope.Type;
