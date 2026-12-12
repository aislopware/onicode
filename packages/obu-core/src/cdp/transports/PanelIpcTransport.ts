import * as Effect from "effect/Effect";

import type { IpcLink } from "../../rpc/ipcProtocol.ts";
import { CdpClosed } from "../errors.ts";
import { type CdpTransport, makeSinkBuffer } from "./CdpTransport.ts";

/** The event the server sends when a panel attach ends; the attach takes no command after it. */
export const PANEL_DETACHED_EVENT = "Inspector.detached";

/**
 * CDP over the `c:"p"` envelopes of one `PanelAttach`. Commands and replies keep CDP's order, the
 * way a WebSocket would; the attach scope on the server owns the page.
 */
export const attach = Effect.fn("PanelIpcTransport.attach")(function* (
  link: IpcLink,
  attachId: number,
) {
  const buffer = makeSinkBuffer();
  yield* link.listenPanel(attachId, {
    message: (frame) => {
      buffer.frame(frame);
      if (frame.id === undefined && frame.method === PANEL_DETACHED_EVENT) buffer.close();
    },
    close: buffer.close,
  });
  yield* Effect.addFinalizer(() => Effect.sync(buffer.close));
  const transport: CdpTransport = {
    send: (frame) =>
      Effect.suspend(() =>
        buffer.isEnded()
          ? Effect.fail(new CdpClosed())
          : link.send({ c: "p", a: attachId, f: frame }).pipe(
              Effect.tapError((cause) =>
                Effect.logDebug("obu.panel_ipc.send_failed", { attachId, cause }),
              ),
              Effect.mapError(() => new CdpClosed()),
            ),
      ),
    start: buffer.start,
  };
  return transport;
});
