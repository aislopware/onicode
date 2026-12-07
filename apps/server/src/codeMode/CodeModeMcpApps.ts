import type { ExecId, RunCodeMcpApp } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import * as ServerConfig from "../config.ts";
import { snapshotMcpApp } from "../mcpApps/McpAppSnapshot.ts";
import type { ExecContext } from "./CodeModeContext.ts";

/** Leaves room under the item detail's 256 KB cap; a larger value reaches the app without it. */
const MAX_CALL_VALUE_BYTES = 96 * 1024;
const encoder = new TextEncoder();

const fits = (value: unknown) => {
  try {
    const json = JSON.stringify(value);
    return json === undefined || encoder.encode(json).byteLength <= MAX_CALL_VALUE_BYTES;
  } catch {
    return false;
  }
};

export interface McpAppCall {
  readonly server: string;
  readonly tool: string;
  readonly resourceUri: string;
  /** The `resources/read` contents of `resourceUri`, blobs as base64. */
  readonly contents: ReadonlyArray<unknown>;
  readonly arguments: unknown;
  readonly result: unknown;
}

/**
 * The MCP App a script's hub calls returned, for its `run_code` item. A script's item shows one
 * app: a later app call replaces the earlier one's snapshot.
 */
export class CodeModeMcpApps extends Context.Service<
  CodeModeMcpApps,
  {
    /** Snapshots the call's `ui://` document; a document that is not an app keeps the last one. */
    readonly capture: (ctx: ExecContext, call: McpAppCall) => Effect.Effect<void>;
    /** The exec's app, once. */
    readonly finish: (execId: ExecId) => Effect.Effect<RunCodeMcpApp | undefined>;
    /** Drops the exec's app and its snapshot, for a reply nobody reads. */
    readonly discard: (execId: ExecId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeMcpApps") {}

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const apps = new Map<ExecId, RunCodeMcpApp & { readonly attachmentId: string }>();

  const remove = (attachmentId: string) => {
    const filePath = resolveAttachmentRelativePath({
      attachmentsDir,
      relativePath: `${attachmentId}.html`,
    });
    return filePath === null ? Effect.void : fileSystem.remove(filePath, { force: true });
  };

  const capture = Effect.fn("CodeModeMcpApps.capture")(function* (
    ctx: ExecContext,
    call: McpAppCall,
  ) {
    const app = yield* snapshotMcpApp({
      attachmentsDir,
      threadId: ctx.threadId,
      server: call.server,
      tool: call.tool,
      resourceUri: call.resourceUri,
      contents: call.contents,
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
    if (app === undefined) return;
    const replaced = apps.get(ctx.execId);
    apps.set(ctx.execId, {
      attachmentId: app.attachmentId,
      oniMcpApp: app,
      ...(fits(call.arguments) ? { arguments: call.arguments } : {}),
      ...(fits(call.result) ? { result: call.result } : {}),
    });
    if (replaced !== undefined) yield* remove(replaced.attachmentId).pipe(Effect.ignore);
  });

  const take = (execId: ExecId) =>
    Effect.sync(() => {
      const app = apps.get(execId);
      apps.delete(execId);
      return app;
    });

  return CodeModeMcpApps.of({
    capture: Effect.fn("CodeModeMcpApps.capture")(function* (ctx, call) {
      yield* capture(ctx, call).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to capture an MCP app; the call keeps its plain result.", {
            server: call.server,
            resourceUri: call.resourceUri,
            error,
          }),
        ),
      );
    }),
    finish: Effect.fn("CodeModeMcpApps.finish")(function* (execId) {
      const taken = yield* take(execId);
      if (taken === undefined) return undefined;
      const { attachmentId: _attachmentId, ...app } = taken;
      return app;
    }),
    discard: Effect.fn("CodeModeMcpApps.discard")(function* (execId) {
      const taken = yield* take(execId);
      if (taken !== undefined) yield* remove(taken.attachmentId).pipe(Effect.ignore);
    }),
  });
});

export const layer = Layer.effect(CodeModeMcpApps, make);
