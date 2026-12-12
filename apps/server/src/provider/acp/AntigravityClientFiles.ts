// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

const CLIENT_FILE_MAX_BYTES = 8 * 1024 * 1024;

/** The on-disk spelling, so a differently cased path cannot pass a case-insensitive volume's roots. */
const canonicalPath = (path: string) =>
  Effect.promise(() =>
    NodeFSP.realpath(path).then(
      (real) => Option.some(real),
      () => Option.none<string>(),
    ),
  );

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Resolve all symlinks, including the final component, before checking workspace containment. */
const resolveClientFilePath = Effect.fn("AntigravityClientFiles.resolveClientFilePath")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    readonly requestPath: string;
    /** Outside `allowedRoots`: never these, then anywhere, or under one of `approved`. */
    readonly deniedRoots?: ReadonlyArray<string>;
    readonly readAnywhere?: boolean;
    readonly approved?: ReadonlyArray<string>;
  }) {
    const { path } = input;
    const outside = EffectAcpErrors.AcpRequestError.invalidParams(
      `Path '${input.requestPath}' is outside the session workspace.`,
    );
    let resolved: string;
    if (path.isAbsolute(input.requestPath)) {
      resolved = path.resolve(input.requestPath);
    } else if (input.cwd !== null && input.cwd !== undefined && path.isAbsolute(input.cwd)) {
      resolved = path.resolve(input.cwd, input.requestPath);
    } else {
      return yield* outside;
    }
    // Canonicalize the deepest existing ancestor, so a link above missing directories cannot escape.
    let candidate = resolved;
    const missingSuffix: Array<string> = [];
    let real: string;
    while (true) {
      const canonical = yield* canonicalPath(candidate);
      if (Option.isSome(canonical)) {
        real = path.join(canonical.value, ...missingSuffix);
        break;
      }
      // Walk up only past missing entries, never dangling or unreadable links.
      const entryExists = yield* input.fileSystem.readLink(candidate).pipe(
        Effect.as(true),
        Effect.catch(() => input.fileSystem.exists(candidate)),
        Effect.orElseSucceed(() => true),
      );
      const parent = path.dirname(candidate);
      if (entryExists || parent === candidate) return yield* outside;
      missingSuffix.unshift(path.basename(candidate));
      candidate = parent;
    }
    // An empty or relative root would resolve against the server's own cwd.
    const canonicalRoots = (roots: ReadonlyArray<string>) =>
      Effect.forEach(
        roots.filter((root) => path.isAbsolute(root)),
        (root) => canonicalPath(root).pipe(Effect.map(Option.getOrElse(() => root))),
      );
    const within = (roots: ReadonlyArray<string>) =>
      roots.some((root) => isInsideRoot(path, root, real));
    if (within(yield* canonicalRoots(input.allowedRoots))) return real;
    if (within(yield* canonicalRoots(input.deniedRoots ?? []))) return yield* outside;
    if (input.readAnywhere === true || within(yield* canonicalRoots(input.approved ?? []))) {
      return real;
    }
    return yield* outside;
  },
);

/** Lines `start` to `start + limit` of a file read as a stream, never more than the read limit. */
const readLineSlice = Effect.fn("AntigravityClientFiles.readLineSlice")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly filePath: string;
  readonly requestPath: string;
  readonly start: number;
  readonly limit: number | undefined;
}) {
  let size = 0;
  let overLimit = false;
  const lines = yield* input.fileSystem.stream(input.filePath).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.drop(input.start),
    (lines) => (input.limit === undefined ? lines : Stream.take(lines, input.limit)),
    Stream.takeWhile((line) => {
      size += line.length + 1;
      overLimit = size > CLIENT_FILE_MAX_BYTES + 1;
      return !overLimit;
    }),
    Stream.runCollect,
    Effect.mapError(() =>
      EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.requestPath}'.`),
    ),
  );
  const content = lines.join("\n");
  if (overLimit || content.includes("\0")) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      `Lines of '${input.requestPath}' are not readable text under ${CLIENT_FILE_MAX_BYTES} bytes.`,
    );
  }
  return { content };
});

export const readAntigravityClientTextFile = Effect.fn("AntigravityClientFiles.readTextFile")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly cwd?: string | null;
    readonly allowedRoots: ReadonlyArray<string>;
    /** Where a file too large to read whole may still be read a line slice at a time. */
    readonly lineSliceRoots?: ReadonlyArray<string>;
    readonly request: EffectAcpSchema.ReadTextFileRequest;
    readonly deniedRoots?: ReadonlyArray<string>;
    readonly readAnywhere?: boolean;
    readonly approved?: ReadonlyArray<string>;
  }): Effect.fn.Return<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError> {
    const filePath = yield* resolveClientFilePath({ ...input, requestPath: input.request.path });
    const info = yield* input.fileSystem
      .stat(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.resourceNotFound(
            `File '${input.request.path}' not found.`,
          ),
        ),
      );
    const line = input.request.line ?? undefined;
    const limit = input.request.limit ?? undefined;
    if (
      info.type === "File" &&
      Number(info.size) > CLIENT_FILE_MAX_BYTES &&
      (line !== undefined || limit !== undefined)
    ) {
      const sliceRoots = yield* Effect.forEach(
        (input.lineSliceRoots ?? []).filter((root) => input.path.isAbsolute(root)),
        (root) => canonicalPath(root).pipe(Effect.map(Option.getOrElse(() => root))),
      );
      if (sliceRoots.some((root) => isInsideRoot(input.path, root, filePath))) {
        return yield* readLineSlice({
          fileSystem: input.fileSystem,
          filePath,
          requestPath: input.request.path,
          start: Math.max(0, (line ?? 1) - 1),
          limit,
        });
      }
    }
    if (info.type !== "File" || Number(info.size) > CLIENT_FILE_MAX_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' is not a readable text file under ${CLIENT_FILE_MAX_BYTES} bytes.`,
      );
    }
    const bytes = yield* input.fileSystem
      .readFile(filePath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.internalError(`Could not read '${input.request.path}'.`),
        ),
      );
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `File '${input.request.path}' is not a UTF-8 text file.`,
        ),
    });
    if (text.includes("\0")) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `File '${input.request.path}' contains binary data.`,
      );
    }
    if (line === undefined && limit === undefined) {
      return { content: text };
    }
    // ACP lines are 1-indexed. `limit` is a line count.
    const lines = text.split("\n");
    const start = Math.max(0, (line ?? 1) - 1);
    const end = limit === undefined ? lines.length : Math.min(lines.length, start + limit);
    return { content: lines.slice(start, end).join("\n") };
  },
);
