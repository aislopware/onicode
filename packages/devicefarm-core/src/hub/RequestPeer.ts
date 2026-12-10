// @effect-diagnostics nodeBuiltinImport:off -- Peers are keyed by the node:net socket the request arrived on.
import type * as NodeNet from "node:net";

import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";

import { unmapIp } from "./ip.ts";

export interface Peer {
  /** The caller's address, IPv4-mapped IPv6 already unmapped. */
  readonly ip: string;
  readonly port: number;
  /** The connection came through `proxy_listen` (PROXY protocol v2). */
  readonly viaProxy: boolean;
}

const proxied = new WeakMap<object, Peer>();

/** Records the address a PROXY v2 header gave for `socket` before the HTTP server sees it. */
export const registerProxied = (socket: NodeNet.Socket, peer: Peer): void => {
  proxied.set(socket, peer);
};

/** Attaches a peer directly to a synthetic request (used by in-memory oneshot tests). */
export const registerRequestPeer = (
  request: HttpServerRequest.HttpServerRequest,
  peer: Peer,
): void => {
  proxied.set(request, peer);
};

export const formatPeerAddr = (peer: Peer): string =>
  peer.ip.includes(":") ? `[${peer.ip}]:${peer.port}` : `${peer.ip}:${peer.port}`;

export const peerOfSocket = (socket: NodeNet.Socket | null | undefined): Peer => {
  if (socket === null || socket === undefined) return { ip: "0.0.0.0", port: 0, viaProxy: false };
  const known = proxied.get(socket);
  if (known !== undefined) return known;
  return {
    ip: unmapIp(socket.remoteAddress ?? "0.0.0.0"),
    port: socket.remotePort ?? 0,
    viaProxy: false,
  };
};

export const peerOf = (request: HttpServerRequest.HttpServerRequest): Peer => {
  const direct = proxied.get(request) ?? proxied.get(request.source);
  if (direct !== undefined) return direct;
  const source = request.source as { readonly socket?: NodeNet.Socket | null } | null;
  if (source !== null && typeof source === "object" && source.socket != null) {
    return peerOfSocket(source.socket);
  }
  const remote = Option.getOrUndefined(request.remoteAddress);
  if (remote !== undefined) {
    return { ip: unmapIp(remote), port: 0, viaProxy: false };
  }
  return { ip: "0.0.0.0", port: 0, viaProxy: false };
};
