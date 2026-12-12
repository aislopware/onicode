import { oniError, type OniError, type ThreadId } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type { PlatformError } from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as CodeModeDocs from "./CodeModeDocs.ts";
import { codeModeRoots, codeModeThreadDirs, legacyCodeModeThreadDirs } from "./codeModePaths.ts";

export interface CodeModeThreadDirs {
  readonly docs: string;
  /** Parent `code-mode-docs` directory holding retained build trees for snapshotted resumes. */
  readonly docsRoot?: string;
  readonly spills: string;
  readonly media: string;
  /** The typings of the user's MCP servers the thread's scripts call. */
  readonly mcpDocs: string;
  readonly index: string;
  /** The system-prompt section listing every script function. */
  readonly signatures: string;
  /** Build-static core `oni.*` signatures (for snapshotted Claude system prompts). */
  readonly coreSignatures: string;
}

/**
 * The directories a code-mode process reads, created before it spawns: Claude drops an
 * `additionalDirectories` entry that does not exist yet.
 */
export class CodeModeDirs extends Context.Service<
  CodeModeDirs,
  {
    readonly forThread: (
      threadId: ThreadId,
      capabilities?: ReadonlySet<string>,
    ) => Effect.Effect<CodeModeThreadDirs, OniError>;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void, PlatformError>;
  }
>()("onicode/codeMode/CodeModeDirs") {}

const MAX_ENSURED_THREAD_DIRS = 512;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const docs = yield* CodeModeDocs.CodeModeDocs;
  const ensured = new Set<string>();

  return CodeModeDirs.of({
    forThread: Effect.fn("CodeMode.ensureThreadDirs")(function* (
      threadId: ThreadId,
      capabilities?: ReadonlySet<string>,
    ) {
      const { dir, index, signatures, coreSignatures } = yield* docs.ensure(capabilities);
      const dirs = codeModeThreadDirs(config.stateDir, threadId);
      const docsRoot = codeModeRoots(config.stateDir).docs;
      if (!ensured.has(threadId)) {
        yield* Effect.forEach([dirs.spills, dirs.media, dirs.mcpDocs], (path) =>
          fs.makeDirectory(path, { recursive: true }),
        ).pipe(
          Effect.mapError((error) =>
            oniError("internal", "The code mode directories could not be created.", {
              reason: "io_failed",
              data: { message: error.message },
            }),
          ),
        );
        if (ensured.size >= MAX_ENSURED_THREAD_DIRS) {
          const oldest = ensured.values().next().value;
          if (oldest !== undefined) ensured.delete(oldest);
        }
        ensured.add(threadId);
      }
      return { docs: dir, docsRoot, ...dirs, index, signatures, coreSignatures };
    }),
    cleanupThread: Effect.fn("CodeMode.cleanupThreadDirs")(function* (threadId: ThreadId) {
      ensured.delete(threadId);
      const dirs = codeModeThreadDirs(config.stateDir, threadId);
      const legacy = legacyCodeModeThreadDirs(config.stateDir, threadId);
      yield* Effect.forEach(
        [dirs.spills, dirs.media, dirs.mcpDocs, legacy.spills, legacy.media, legacy.mcpDocs],
        (path) => fs.remove(path, { recursive: true, force: true }),
      );
      ensured.delete(threadId);
    }),
  });
});

export const layer = Layer.effect(CodeModeDirs, make);
