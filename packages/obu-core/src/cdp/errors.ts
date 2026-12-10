import * as Schema from "effect/Schema";

import { type Dispatched, ObuWorkerError } from "../rpc/errors.ts";
import { stringAt } from "./json.ts";

/** The browser answered a command with a protocol error. `data` never reaches the message. */
export class CdpError extends Schema.TaggedError<CdpError>()("CdpError", {
  code: Schema.Number,
  cdpMessage: Schema.String,
  data: Schema.optionalKey(Schema.Json),
}) {
  override get message(): string {
    return `CDP error (${this.code}) ${this.cdpMessage}`;
  }
}

export class CdpClosed extends Schema.TaggedError<CdpClosed>()("CdpClosed", {}) {
  override get message(): string {
    return "browser connection closed";
  }
}

const formatDuration = (ms: number): string => (ms >= 1000 ? `${ms / 1000}s` : `${ms}ms`);

export class CdpTimeout extends Schema.TaggedError<CdpTimeout>()("CdpTimeout", {
  timeoutMs: Schema.Number,
}) {
  override get message(): string {
    return `CDP command timed out after ${formatDuration(this.timeoutMs)} - degraded:true (client-side: this command did not answer within the deadline; outcome unknown - observe before retrying input)`;
  }
}

/** The connection to the browser could not be made or broke. */
export class CdpTransportError extends Schema.TaggedError<CdpTransportError>()(
  "CdpTransportError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `CDP transport closed: ${this.reason} - degraded:true (client-side connection failure; the page itself did not fail)`;
  }
}

export class ReaderError extends Schema.TaggedError<ReaderError>()("ReaderError", {
  reason: Schema.Literals(["no-frame", "document-changing", "unavailable"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "no-frame":
        return "reader world: the target has no frame";
      case "document-changing":
        return "reader world: the document kept changing";
      case "unavailable":
        return "reader world unavailable: this target cannot run the page matcher apart from the page";
    }
  }
}

/** HTTP discovery failed. `endpoint` is `host:port` only: an endpoint path can carry a token. */
export class DiscoveryError extends Schema.TaggedError<DiscoveryError>()("DiscoveryError", {
  endpoint: Schema.String,
  operation: Schema.String,
  reason: Schema.String,
  status: Schema.optionalKey(Schema.Number),
}) {
  override get message(): string {
    const status = this.status === undefined ? "" : ` (HTTP ${this.status})`;
    return `HTTP error talking to browser debug endpoint: ${this.operation} on ${this.endpoint}${status}: ${this.reason}`;
  }
}

export class NoPageTarget extends Schema.TaggedError<NoPageTarget>()("NoPageTarget", {}) {
  override get message(): string {
    return "no page target available";
  }
}

/** What a page command can fail with. */
export type CdpFailure = CdpError | CdpClosed | CdpTimeout;

export type ObuFailure =
  | CdpFailure
  | CdpTransportError
  | ReaderError
  | DiscoveryError
  | NoPageTarget;

/** The wire error `obu data` reports for a driver failure (`ObuDataError::from_obu`). */
export const toObuWorkerError = (error: ObuFailure, dispatched: Dispatched): ObuWorkerError => {
  if (error._tag === "CdpError") {
    const code = stringAt(error.data, "code");
    if (code !== undefined) {
      const controlReason = stringAt(error.data, "controlReason");
      return new ObuWorkerError({
        code,
        message: error.message,
        dispatched,
        ...(controlReason === undefined ? {} : { controlReason }),
      });
    }
  }
  if (error._tag === "CdpClosed" || error._tag === "CdpTransportError") {
    return new ObuWorkerError({
      code: "BROWSER_CLOSED",
      message: `the browser is gone: ${error.message}`,
      dispatched,
    });
  }
  return new ObuWorkerError({ code: "DRIVER_ERROR", message: error.message, dispatched });
};

const STALE_CONTEXT = [
  "Cannot find context",
  "Execution context was destroyed",
  "Inspected target navigated",
] as const;

/** A read whose document went away under it (`CdpSession::is_stale_context_err`). */
export const isStaleContext = (error: { readonly message: string }): boolean =>
  STALE_CONTEXT.some((needle) => error.message.includes(needle));
