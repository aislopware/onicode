import {
  cancelLoopbackAuthCallback,
  receiveLoopbackAuthCallback,
} from "@onicode/shared/loopbackAuthCallback";
import { mcpAuthorizationRequest, mcpCallbackUrl } from "@onicode/shared/mcpAuthorizationRequest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

class McpOAuthCallbackError extends Schema.TaggedError<McpOAuthCallbackError>()(
  "McpOAuthCallbackError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

const Request = Schema.String.check(Schema.isMaxLength(16_384));

/**
 * Opens an MCP server's sign-in page and receives its loopback redirect here, wherever the
 * environment runs; the renderer hands the redirect to the environment's `complete`.
 */
export const receiveMcpOAuthCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RECEIVE_MCP_OAUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.mcpOAuth.receive")(function* (authorizationUrl) {
    const shell = yield* ElectronShell.ElectronShell;
    const windows = yield* ElectronWindow.ElectronWindow;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<ElectronShell.ElectronShell>());
    const callbackUrl = yield* Effect.tryPromise({
      try: (signal) => {
        const request = mcpAuthorizationRequest(authorizationUrl);
        return receiveLoopbackAuthCallback(request, {
          callbackUrl: (value) => mcpCallbackUrl(value, request),
          portInUse: "The sign-in's callback port is in use on this computer.",
          openWhenPortInUse: true,
          openBrowser: (url) => runPromise(shell.openExternal(url)),
          signal,
        });
      },
      catch: (cause) =>
        new McpOAuthCallbackError({
          detail: cause instanceof Error ? cause.message : "Could not receive the sign-in here.",
        }),
    });
    const window = yield* windows.currentMainOrFirst;
    if (Option.isSome(window)) yield* windows.reveal(window.value);
    return callbackUrl;
  }),
});

export const cancelMcpOAuthCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_MCP_OAUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: Schema.Void,
  handler: (authorizationUrl) =>
    Effect.try({
      try: () => cancelLoopbackAuthCallback(mcpAuthorizationRequest(authorizationUrl).state),
      catch: () => new McpOAuthCallbackError({ detail: "Invalid sign-in request." }),
    }),
});
