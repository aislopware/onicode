import * as Schema from "effect/Schema";

import { skipNone } from "./serde.ts";

export const IOS_DIAG_MAX_BYTES = 128 << 20;
export const IOS_DIAG_DEFAULT_DURATION_SECS = 5;
export const IOS_DIAG_MAX_DURATION_SECS = 60;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const BUNDLE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Relative path inside an iOS crash or app-container domain (no traversal, leading slash, or flag prefix). */
export const validateIosRelPath = (value: string): string | undefined => {
  if (value.length === 0 || value.length > 512) {
    return "path must be 1..512 characters";
  }
  if (CONTROL_CHAR_RE.test(value)) {
    return "path must not contain control characters";
  }
  if (value.startsWith("/") || value.startsWith("\\") || value.startsWith("-")) {
    return "path must be relative and must not start with '-'";
  }
  if (value.includes("\\")) {
    return "path must use '/' separators";
  }
  for (const segment of value.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      return "path must not contain empty, '.', or '..' segments";
    }
  }
  return undefined;
};

export const validateIosBundleId = (value: string): string | undefined => {
  if (!BUNDLE_ID_RE.test(value) || value.includes("..")) {
    return "invalid iOS bundle identifier";
  }
  return undefined;
};

export const validateIosProfileId = (value: string): string | undefined => {
  if (!PROFILE_ID_RE.test(value)) {
    return "invalid iOS condition profile identifier";
  }
  return undefined;
};

const IosRelPath = Schema.String.check(
  Schema.makeFilter((value) => validateIosRelPath(value) ?? true),
);

const IosBundleId = Schema.String.check(
  Schema.makeFilter((value) => validateIosBundleId(value) ?? true),
);

const IosProfileId = Schema.String.check(
  Schema.makeFilter((value) => validateIosProfileId(value) ?? true),
);

const IosPid = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0x7fff_ffff }));
const IosDurationSecs = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: IOS_DIAG_MAX_DURATION_SECS }),
);

const requirePidOrBundleId = <T extends { readonly pid?: number; readonly bundle_id?: string }>(
  value: T,
): true | string =>
  value.pid !== undefined || value.bundle_id !== undefined
    ? true
    : "either pid or bundle_id is required";

const TargetProcessFields = {
  pid: skipNone(IosPid),
  bundle_id: skipNone(IosBundleId),
};

export const IosDiagOp = Schema.Union([
  Schema.Struct({ op: Schema.tag("crash_list") }),
  Schema.Struct({ op: Schema.tag("crash_pull"), path: IosRelPath }),
  Schema.Struct({
    op: Schema.tag("container_list"),
    bundle_id: IosBundleId,
    subdirectory: skipNone(IosRelPath),
  }),
  Schema.Struct({
    op: Schema.tag("container_pull"),
    bundle_id: IosBundleId,
    path: IosRelPath,
  }),
  Schema.Struct({ op: Schema.tag("processes") }),
  Schema.Struct({ op: Schema.tag("sysmon") }),
  Schema.Struct({ op: Schema.tag("fps"), duration_secs: skipNone(IosDurationSecs) }),
  Schema.Struct({ op: Schema.tag("graphics"), duration_secs: skipNone(IosDurationSecs) }),
  Schema.Struct({ op: Schema.tag("memgraph"), ...TargetProcessFields }).check(
    Schema.makeFilter(requirePidOrBundleId),
  ),
  Schema.Struct({ op: Schema.tag("dyld_metrics"), ...TargetProcessFields }).check(
    Schema.makeFilter(requirePidOrBundleId),
  ),
  Schema.Struct({ op: Schema.tag("vm_regions"), ...TargetProcessFields }).check(
    Schema.makeFilter(requirePidOrBundleId),
  ),
  Schema.Struct({ op: Schema.tag("memory_warning"), ...TargetProcessFields }).check(
    Schema.makeFilter(requirePidOrBundleId),
  ),
  Schema.Struct({ op: Schema.tag("condition_list") }),
  Schema.Struct({ op: Schema.tag("condition_set"), profile_id: IosProfileId }),
  Schema.Struct({ op: Schema.tag("condition_clear") }),
]);
export type IosDiagOp = typeof IosDiagOp.Type;

export const IosDiagOpJson = Schema.fromJsonString(IosDiagOp);

export const iosDiagContentType = (op: IosDiagOp): string => {
  switch (op.op) {
    case "crash_pull":
    case "container_pull":
    case "memgraph":
      return "application/octet-stream";
    case "fps":
    case "graphics":
      return "application/x-ndjson; charset=utf-8";
    default:
      return "application/json; charset=utf-8";
  }
};

export const isBinaryIosDiagOp = (op: IosDiagOp): boolean =>
  op.op === "crash_pull" || op.op === "container_pull" || op.op === "memgraph";

export const isMutatingIosDiagOp = (op: IosDiagOp): boolean =>
  op.op === "condition_set" || op.op === "condition_clear" || op.op === "memory_warning";

export const clampIosDiagDurationSecs = (durationSecs: number | undefined): number => {
  if (durationSecs === undefined || !Number.isFinite(durationSecs)) {
    return IOS_DIAG_DEFAULT_DURATION_SECS;
  }
  return Math.min(IOS_DIAG_MAX_DURATION_SECS, Math.max(1, Math.trunc(durationSecs)));
};
