// oxlint-disable effecttsgo/node-builtin-import -- File upload paths are normalized against platform path conventions.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { CdpSession } from "../cdp/CdpSession.ts";
import { at, isJsonObject, numberAt, stringAt } from "../cdp/json.ts";
import * as SecureFs from "../core/SecureFs.ts";
import { PAGE_SCRIPTS } from "../pageScripts.generated.ts";

export class UploadPathError extends Schema.TaggedError<UploadPathError>()("UploadPathError", {
  path: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `cannot upload '${this.path}': ${this.reason}`;
  }
}

export interface UploadReadback {
  readonly count: number;
  readonly name?: string;
  readonly size?: number;
  readonly read?: string;
}

export type UploadCheck =
  | {
      readonly _tag: "Verified";
      readonly name: string;
      readonly size: number;
      readonly count: number;
    }
  | { readonly _tag: "Empty" }
  | { readonly _tag: "Unreadable"; readonly name: string; readonly readError: string }
  | { readonly _tag: "Unverified" };

export interface UploadResult {
  readonly files: ReadonlyArray<string>;
  readonly check: UploadCheck;
  readonly summary: string;
}

export const judgeUploadReadback = (readback: UploadReadback | undefined): UploadCheck => {
  if (readback === undefined) return { _tag: "Unverified" };
  if (readback.count === 0) return { _tag: "Empty" };
  if (readback.read !== undefined && readback.read !== "ok") {
    return {
      _tag: "Unreadable",
      name: readback.name ?? "",
      readError: readback.read,
    };
  }
  return {
    _tag: "Verified",
    name: readback.name ?? "",
    size: readback.size ?? 0,
    count: readback.count,
  };
};

export const formatUploadResult = (files: ReadonlyArray<string>, check: UploadCheck): string => {
  switch (check._tag) {
    case "Verified": {
      const label = check.name.length > 0 ? check.name : NodePath.basename(files[0] ?? "");
      const extra = check.count > 1 ? ` (+${check.count - 1} more)` : "";
      return `uploaded ${label}${extra} (${check.size} bytes)`;
    }
    case "Empty":
      return "upload did not attach any files to the input (input.files is empty)";
    case "Unreadable":
      return `browser could not read '${check.name}' (${check.readError}) - path may be outside browser sandbox`;
    case "Unverified":
      return `attached ${files.length} file(s) (readback unavailable)`;
  }
};

export const resolveUploadPaths = Effect.fn("Upload.resolveUploadPaths")(function* (
  paths: ReadonlyArray<string>,
) {
  const fs = yield* SecureFs.SecureFs;
  if (paths.length === 0) {
    return yield* new UploadPathError({ path: "", reason: "at least one file path is required" });
  }
  const resolved: Array<string> = [];
  for (const raw of paths) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return yield* new UploadPathError({ path: raw, reason: "empty file path" });
    }
    const absolute = NodePath.resolve(trimmed);
    const stat = yield* fs
      .stat(absolute)
      .pipe(
        Effect.mapError((error) => new UploadPathError({ path: absolute, reason: error.message })),
      );
    if (stat === undefined) {
      return yield* new UploadPathError({ path: absolute, reason: "file does not exist" });
    }
    if (!stat.isFile) {
      return yield* new UploadPathError({ path: absolute, reason: "path is not a regular file" });
    }
    const canonical = yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => absolute));
    resolved.push(canonical);
  }
  return resolved;
});

const parseReadback = (reply: unknown): UploadReadback | undefined => {
  const value = at(reply, "result", "value");
  if (!isJsonObject(value)) return undefined;
  const count = numberAt(value, "count");
  if (count === undefined) return undefined;
  const name = stringAt(value, "name");
  const size = numberAt(value, "size");
  const read = stringAt(value, "read");
  return {
    count,
    ...(name === undefined ? {} : { name }),
    ...(size === undefined ? {} : { size }),
    ...(read === undefined ? {} : { read }),
  };
};

export const readbackUpload = Effect.fn("Upload.readbackUpload")(function* (
  session: CdpSession,
  objectId: string,
) {
  const reply = yield* session
    .send("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: PAGE_SCRIPTS.actionUploadReadback,
      returnByValue: true,
      awaitPromise: true,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  return judgeUploadReadback(parseReadback(reply));
});

export const uploadFilesToObject = Effect.fn("Upload.uploadFilesToObject")(function* (
  session: CdpSession,
  objectId: string,
  paths: ReadonlyArray<string>,
) {
  const files = yield* resolveUploadPaths(paths);
  yield* session.send("DOM.setFileInputFiles", {
    objectId,
    files: [...files],
  });
  const check = yield* readbackUpload(session, objectId);
  const result: UploadResult = {
    files,
    check,
    summary: formatUploadResult(files, check),
  };
  return result;
});

export const uploadFilesToBackendNode = Effect.fn("Upload.uploadFilesToBackendNode")(function* (
  session: CdpSession,
  backendNodeId: number,
  paths: ReadonlyArray<string>,
) {
  const files = yield* resolveUploadPaths(paths);
  yield* session.send("DOM.setFileInputFiles", {
    backendNodeId,
    files: [...files],
  });
  const resolved = yield* session
    .send("DOM.resolveNode", { backendNodeId })
    .pipe(Effect.orElseSucceed(() => undefined));
  const objectId = stringAt(resolved, "object", "objectId");
  const check: UploadCheck =
    objectId === undefined ? { _tag: "Unverified" } : yield* readbackUpload(session, objectId);
  const result: UploadResult = {
    files,
    check,
    summary: formatUploadResult(files, check),
  };
  return result;
});
