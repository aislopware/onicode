import { oniError, type OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import * as CodeModeSpills from "./CodeModeSpills.ts";
import type { FsLinesResult, FsReadResult } from "./fileReads.ts";
import * as HubPolicy from "./HubPolicy.ts";
import type {
  OniFsEditInput,
  OniFsLinesInput,
  OniFsReadInput,
  OniFsRemoveInput,
  OniFsWriteInput,
} from "./oniFsOps.ts";

/** `oni.fs`, confined like the provider's own `Read` and `Edit`. */
export class OniFs extends Context.Service<
  OniFs,
  {
    readonly read: (
      ctx: ExecContext,
      input: OniFsReadInput,
    ) => Effect.Effect<FsReadResult, OniError>;
    readonly lines: (
      ctx: ExecContext,
      input: OniFsLinesInput,
    ) => Effect.Effect<FsLinesResult, OniError>;
    readonly write: (
      ctx: ExecContext,
      input: OniFsWriteInput,
    ) => Effect.Effect<{ readonly bytes: number }, OniError>;
    readonly edit: (
      ctx: ExecContext,
      input: OniFsEditInput,
    ) => Effect.Effect<{ readonly replacements: number }, OniError>;
    /** `removed` counts every file, link and directory deleted. */
    readonly remove: (
      ctx: ExecContext,
      input: OniFsRemoveInput,
    ) => Effect.Effect<{ readonly removed: number }, OniError>;
  }
>()("onicode/codeMode/OniFs") {}

const fsFailure = (raw: string) => (error: PlatformError.PlatformError) =>
  error.reason._tag === "NotFound"
    ? oniError("not_found", `${raw} does not exist.`)
    : error.reason._tag === "PermissionDenied"
      ? oniError("permission_denied", `${raw} could not be changed: the system refused.`)
      : oniError("internal", `${raw} could not be changed.`, {
          reason: "io_failed",
          data: { message: error.message },
        });

const countOccurrences = (text: string, search: string) => {
  let count = 0;
  for (let at = text.indexOf(search); at !== -1; at = text.indexOf(search, at + search.length)) {
    count += 1;
  }
  return count;
};

const make = Effect.gen(function* () {
  const policy = yield* HubPolicy.HubPolicy;
  const spills = yield* CodeModeSpills.CodeModeSpills;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // One lease per workspace: no other oni.fs write changes the tree while one runs.
  const leased = <A>(ctx: ExecContext, effect: Effect.Effect<A, OniError>) =>
    withWorkspaceLease(fileSystem, path, ctx.cwd, effect);

  /** Every entry under `root`, by `lstat`: a symlink is a leaf and is never followed. */
  // Untraced: it recurses once per tree entry, inside OniFs.remove's span.
  const walk: (root: string) => Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> =
    Effect.fnUntraced(function* (root: string) {
      const info = yield* fileSystem.lstat(root);
      if (info.type !== "Directory") return [root];
      const names = yield* fileSystem.readDirectory(root);
      const children = yield* Effect.forEach(names, (name) => walk(path.join(root, name)));
      return [root, ...children.flat()];
    });

  return OniFs.of({
    read: Effect.fn("OniFs.read")(function* (ctx, input) {
      const target = yield* policy.confineRead(ctx, input.path);
      return yield* spills.read(ctx.threadId, target, input);
    }),
    lines: Effect.fn("OniFs.lines")(function* (ctx, input) {
      const target = yield* policy.confineRead(ctx, input.path);
      return yield* spills.lines(ctx.threadId, target, input);
    }),
    write: Effect.fn("OniFs.write")(function* (ctx, input) {
      return yield* leased(
        ctx,
        Effect.gen(function* () {
          const target = yield* policy.confineWrite(ctx, input.path);
          const failed = fsFailure(input.path);
          if (input.createDirs === true) {
            yield* fileSystem
              .makeDirectory(path.dirname(target), { recursive: true })
              .pipe(Effect.mapError(failed));
          }
          yield* fileSystem.writeFileString(target, input.content).pipe(Effect.mapError(failed));
          return { bytes: new TextEncoder().encode(input.content).byteLength };
        }),
      );
    }),
    edit: Effect.fn("OniFs.edit")(function* (ctx, input) {
      return yield* leased(
        ctx,
        Effect.gen(function* () {
          const target = yield* policy.confineWrite(ctx, input.path);
          const failed = fsFailure(input.path);
          const text = yield* fileSystem.readFileString(target).pipe(Effect.mapError(failed));
          const matches = countOccurrences(text, input.oldString);
          if (matches === 0 || (matches > 1 && input.replaceAll !== true)) {
            return yield* oniError(
              "conflict",
              matches === 0
                ? `oldString is not in ${input.path}.`
                : `oldString occurs ${matches} times in ${input.path}; pass replaceAll or a longer oldString.`,
              { reason: "edit_mismatch", data: { matches } },
            );
          }
          yield* fileSystem
            .writeFileString(target, text.split(input.oldString).join(input.newString))
            .pipe(Effect.mapError(failed));
          return { replacements: matches };
        }),
      );
    }),
    remove: Effect.fn("OniFs.remove")(function* (ctx, input) {
      return yield* leased(
        ctx,
        Effect.gen(function* () {
          const target = yield* policy.confineWrite(ctx, input.path, { noFollow: true });
          const failed = fsFailure(input.path);
          const entries = yield* walk(target).pipe(Effect.mapError(failed));
          if (entries.length > 1 && input.recursive !== true) {
            return yield* oniError(
              "conflict",
              `${input.path} is a directory that is not empty; pass recursive: true.`,
              { data: { entries: entries.length - 1 } },
            );
          }
          // Canon 50 R3: every descendant passes the write rules before anything is deleted.
          for (const entry of entries.slice(1)) {
            yield* policy.confineWrite(ctx, entry, { noFollow: true }).pipe(
              Effect.mapError((error) =>
                oniError(error.code, error.message, {
                  ...(error.reason === undefined ? {} : { reason: error.reason }),
                  data: { path: entry },
                }),
              ),
            );
          }
          yield* fileSystem.remove(target, { recursive: true }).pipe(Effect.mapError(failed));
          return { removed: entries.length };
        }),
      );
    }),
  });
});

export const layer = Layer.effect(OniFs, make);
