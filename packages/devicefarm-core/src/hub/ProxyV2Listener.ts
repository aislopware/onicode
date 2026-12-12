// oxlint-disable effecttsgo/node-builtin-import -- PROXY v2 needs the raw node:net socket before node:http parses it.
import type * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isLoopbackIp, unmapIp } from "./ip.ts";
import { FIXED_HEADER_LENGTH, headerLength, parse } from "./ProxyProtocol.ts";
import { registerProxied } from "./RequestPeer.ts";
import { splitHost } from "./util.ts";

export class ProxyListenError extends Schema.TaggedError<ProxyListenError>()("ProxyListenError", {
  listen: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `proxy_listen ${this.listen}: ${this.reason}`;
  }
}

const HEADER_TIMEOUT_MS = 5_000;

/** `host:port` (IPv6 hosts bracketed) as `[host, port]`, brackets removed. */
export const parseListen = (listen: string): readonly [host: string, port: number] | undefined => {
  const [host, port] = splitHost(listen);
  if (port === undefined || !/^\d+$/.test(port)) return undefined;
  const portNumber = Number(port);
  if (portNumber > 0xffff) return undefined;
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return [bare, portNumber];
};

/**
 * Reads exactly one PROXY v2 header from `socket`, then hands the socket, with any bytes read
 * past the header put back, to `httpServer` as if it had accepted it.
 */
const adopt = (socket: NodeNet.Socket, httpServer: NodeHttp.Server) => {
  let buffered: Buffer = Buffer.alloc(0);
  let needed = FIXED_HEADER_LENGTH;
  const realPeer = {
    ip: unmapIp(socket.remoteAddress ?? "127.0.0.1"),
    port: socket.remotePort ?? 0,
  };
  // oxlint-disable-next-line effecttsgo/global-timers -- raw node:net PROXY v2 handshake timeout runs outside any Effect fiber
  const timer = setTimeout(() => {
    cleanup();
    socket.destroy();
  }, HEADER_TIMEOUT_MS);
  const cleanup = () => {
    clearTimeout(timer);
    socket.removeListener("data", onData);
    socket.removeListener("error", onError);
  };
  const onError = () => {
    cleanup();
    socket.destroy();
  };
  const onData = (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    if (buffered.length < needed) return;
    if (needed === FIXED_HEADER_LENGTH) {
      const length = headerLength(buffered.subarray(0, FIXED_HEADER_LENGTH));
      if (!length.ok) return onError();
      needed = length.value;
      if (buffered.length < needed) return;
    }
    const header = parse(buffered.subarray(0, needed));
    if (!header.ok) return onError();
    const rest = buffered.subarray(needed);
    cleanup();
    socket.pause();
    registerProxied(
      socket,
      header.value._tag === "Proxy"
        ? { ip: unmapIp(header.value.ip), port: header.value.port, viaProxy: true }
        : { ...realPeer, viaProxy: true },
    );
    if (rest.length > 0) socket.unshift(rest);
    httpServer.emit("connection", socket);
    socket.resume();
  };
  socket.on("error", onError);
  socket.on("data", onData);
};

/**
 * A loopback-only listener for `tailscale serve`, which forwards each connection with a PROXY v2
 * header carrying the caller's tailnet address. Anyone who can connect may claim any address,
 * so a non-loopback bind fails the layer.
 */
export const make = Effect.fn("ProxyV2Listener.make")(function* (
  listen: string,
  httpServer: NodeHttp.Server,
) {
  const parsed = parseListen(listen);
  if (parsed === undefined) {
    return yield* new ProxyListenError({ listen, reason: "expected host:port" });
  }
  const [host, port] = parsed;
  const server = NodeNet.createServer({ allowHalfOpen: false }, (socket) =>
    adopt(socket, httpServer),
  );
  yield* Effect.acquireRelease(
    Effect.callback<void, ProxyListenError>((resume) => {
      const onError = (cause: Error) =>
        resume(Effect.fail(new ProxyListenError({ listen, reason: "bind failed", cause })));
      server.once("error", onError);
      server.listen(port, host, () => {
        server.removeListener("error", onError);
        resume(Effect.void);
      });
    }),
    // Adopted sockets belong to the HTTP server from here on; it closes them itself.
    () => Effect.sync(() => server.close()),
  );
  const address = server.address();
  if (address === null || typeof address === "string" || !isLoopbackIp(address.address)) {
    return yield* new ProxyListenError({
      listen,
      reason: "proxy_listen must be a loopback address",
    });
  }
  return { host: address.address, port: address.port };
});
