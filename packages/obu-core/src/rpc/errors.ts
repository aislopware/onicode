import * as Schema from "effect/Schema";

export const Dispatched = Schema.Literals(["no", "unknown"]);
export type Dispatched = typeof Dispatched.Type;

/**
 * Every worker failure on the wire, forward and reverse. The fields are `obu data`'s error `data`:
 * `code` is a refusal (`COVERED`, …), `TAB_NOT_FOUND`, `BROWSER_CLOSED`, `RESULT_TOO_LARGE`, …
 */
export class ObuWorkerError extends Schema.TaggedError<ObuWorkerError>()("ObuWorkerError", {
  code: Schema.String,
  message: Schema.String,
  dispatched: Dispatched,
  detail: Schema.optionalKey(Schema.String),
  by: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
  retryAfterMs: Schema.optionalKey(Schema.Number),
  controlReason: Schema.optionalKey(Schema.String),
}) {}

export const isObuWorkerError = Schema.is(ObuWorkerError);

/** The IPC channel to the peer process closed; nothing more can be sent or received on it. */
export class IpcClosed extends Schema.TaggedError<IpcClosed>()("IpcClosed", {
  channel: Schema.Literals(["f", "r", "p"]),
}) {
  override get message(): string {
    return "the worker IPC channel closed";
  }
}
