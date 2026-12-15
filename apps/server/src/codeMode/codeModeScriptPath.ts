// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { oniError } from "@onicode/contracts";
import * as Effect from "effect/Effect";

import type { ExecContext } from "./CodeModeContext.ts";

/**
 * A path a script named, as its own process would open it: resolved against the checkout, then
 * the realpath of its nearest existing ancestor plus the rest, so a file not yet written resolves.
 */
export const codeModeScriptPath = (ctx: Pick<ExecContext, "cwd">, raw: string) =>
  Effect.promise(async () => {
    const logical = NodePath.resolve(ctx.cwd, raw);
    const missing: Array<string> = [];
    let current = logical;
    for (;;) {
      try {
        return NodePath.join(await NodeFSP.realpath(current), ...missing.toReversed());
      } catch {
        const parent = NodePath.dirname(current);
        if (parent === current) return logical;
        missing.push(NodePath.basename(current));
        current = parent;
      }
    }
  }).pipe(Effect.withSpan("CodeMode.scriptPath"));

/** Writes raw bytes to a script-resolved destination path, creating parent directories as needed. */
export const writeCodeModeScriptFile = (targetPath: string, bytes: Uint8Array) =>
  Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
      await NodeFSP.writeFile(targetPath, bytes);
    },
    catch: (cause) => oniError("internal", `Failed to write ${targetPath}: ${String(cause)}`),
  }).pipe(Effect.withSpan("CodeMode.writeScriptFile"));
