// @effect-diagnostics nodeBuiltinImport:off - Buffer measures UTF-8 without encoding the whole string.
import * as NodeBuffer from "node:buffer";

import type { FromClientEncoded, FromServerEncoded } from "effect/rpc/RpcMessage";
import type * as Schema from "effect/Schema";

/** Largest envelope either side sends with content it cannot bound up front (an `Exit`). */
export const FRAME_CAP = 8 * 1024 * 1024;

/** `f`: forward `ObuWorkerRpcs`; `r`: reverse `PanelCdpRpcs`; `p`: panel CDP frames of one attach. */
export type RpcChannel = "f" | "r";
export type Channel = RpcChannel | "p";

export interface CdpErrorPayload {
  readonly code: number;
  readonly message: string;
  readonly data?: Schema.Json;
}

/** One CDP message as it crosses the wire: a command, its reply, or an event. */
export interface CdpFrame {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Schema.JsonObject;
  readonly sessionId?: string;
  readonly result?: Schema.JsonObject;
  readonly error?: CdpErrorPayload;
}

export type RpcMessage = FromClientEncoded | FromServerEncoded;

export type Envelope =
  | { readonly c: RpcChannel; readonly m: RpcMessage }
  | { readonly c: "p"; readonly a: number; readonly f: CdpFrame };

const isRecord = (value: unknown): value is { readonly [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRpcMessage = (value: unknown): value is RpcMessage =>
  isRecord(value) && typeof value._tag === "string";

const isCdpFrame = (value: unknown): value is CdpFrame =>
  isRecord(value) &&
  (value.id === undefined || typeof value.id === "number") &&
  (value.method === undefined || typeof value.method === "string");

/** The envelope a peer sent, or `undefined` for anything that is not one. */
export const decodeEnvelope = (value: unknown): Envelope | undefined => {
  if (!isRecord(value)) return undefined;
  const channel = value.c;
  switch (channel) {
    case "f":
    case "r":
      return isRpcMessage(value.m) ? { c: channel, m: value.m } : undefined;
    case "p":
      return typeof value.a === "number" && isCdpFrame(value.f)
        ? { c: "p", a: value.a, f: value.f }
        : undefined;
    default:
      return undefined;
  }
};

/** UTF-8 size of the envelope as JSON IPC serializes it. */
export const encodedSize = (envelope: Envelope): number =>
  NodeBuffer.Buffer.byteLength(JSON.stringify(envelope), "utf8");
