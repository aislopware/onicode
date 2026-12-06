import type { CodeModeDisposition, OpAccess } from "@onicode/contracts";
import { isLocalLoopbackHost } from "@onicode/shared/hostClassification";

import type { CodeModeProvider } from "./CodeModeContext.ts";
import { EXEC_READ_OPS } from "./ops/execOps.ts";

export const FETCH_READ_OP = "oni.fetch.read";
export const FETCH_WRITE_OP = "oni.fetch.write";

/** `localhost`, `127.x` or `[::1]` as written in the URL: the only hosts that may reach loopback. */
export const isLoopbackLiteralUrl = (url: string): boolean =>
  URL.canParse(url) && isLocalLoopbackHost(new URL(url).hostname);

/**
 * What a call does for the taint rule (§2.5): `source` returns content someone other than the
 * user wrote, `sink` publishes where someone other than the user reads it, `both`, or `none`.
 * Every op states it, so a new op cannot fall out of the rule by omission.
 */
export type TaintClass = "source" | "sink" | "both" | "none";

export const readsUntrustedClass = (taint: TaintClass) => taint === "source" || taint === "both";
export const publishesClass = (taint: TaintClass) => taint === "sink" || taint === "both";

export interface TaintOp {
  readonly op: string;
  readonly access: OpAccess;
  readonly taint: TaintClass;
}

export interface TaintEntry {
  readonly op: TaintOp;
  /** `oni.fetch.*` only: the constant-folded URL origin; absent means any origin. */
  readonly origin?: string | undefined;
  readonly disposition: CodeModeDisposition;
}

export interface TaintSummary {
  readonly sources: ReadonlyArray<string>;
  readonly sinks: ReadonlyArray<string>;
}

const offLoopback = (entry: Pick<TaintEntry, "origin">) =>
  entry.origin === undefined || !isLoopbackLiteralUrl(entry.origin);

type TaintCall = Pick<TaintEntry, "op" | "origin">;

export const isFetchOp = (op: string) => op === FETCH_READ_OP || op === FETCH_WRITE_OP;

/** A fetch of a loopback-literal origin is neither: it reaches only the user's own machine. */
const classApplies = (entry: TaintCall) => !isFetchOp(entry.op.op) || offLoopback(entry);

export const isTaintSource = (entry: TaintCall) =>
  readsUntrustedClass(entry.op.taint) && classApplies(entry);

export const isTaintSink = (entry: TaintCall) =>
  publishesClass(entry.op.taint) && classApplies(entry);

/**
 * Whether a success sets the exec's latch at the gate. A fetch's run sets it by its URL, an exec
 * read's by what the exec or recorded call it returns read.
 */
export const latchesOnSuccess = (op: Pick<TaintOp, "op" | "taint">) =>
  readsUntrustedClass(op.taint) && !isFetchOp(op.op) && !EXEC_READ_OPS.has(op.op);

const labels = (entries: ReadonlyArray<TaintEntry>) =>
  [
    ...new Set(
      entries.map((entry) =>
        entry.origin === undefined ? entry.op.op : `${entry.op.op} ${entry.origin}`,
      ),
    ),
  ].toSorted();

/**
 * The static same-script rule: a script that both reads untrusted content and publishes asks
 * before each publish, unless the thread runs with full access or bypass. `deny` stays `deny`;
 * under `approvalPolicy: "never"` the raised sink is refused, as every other ask is there.
 */
export const applyTaint = <E extends TaintEntry>(input: {
  readonly entries: ReadonlyArray<E>;
  readonly unrestricted: boolean;
  readonly approvalNever: boolean;
}): { readonly entries: ReadonlyArray<E>; readonly taint?: TaintSummary } => {
  const sources = input.entries.filter(isTaintSource);
  const sinks = input.entries.filter(isTaintSink);
  // A lone remote write is both, but its answer cannot feed its own request.
  const alone = sources.length === 1 && sinks.length === 1 && sources[0] === sinks[0];
  if (sources.length === 0 || sinks.length === 0 || alone || input.unrestricted) {
    return { entries: input.entries };
  }
  const raised: CodeModeDisposition = input.approvalNever ? "deny" : "ask";
  return {
    entries: input.entries.map((entry) =>
      isTaintSink(entry) && entry.disposition === "allow"
        ? { ...entry, disposition: raised }
        : entry,
    ),
    taint: { sources: labels(sources), sinks: labels(sinks) },
  };
};

/**
 * The same rule for one call of a background exec judged against the live mode: when its
 * manifest reads untrusted content, an `allow` for a sink becomes what a fresh boundary gives.
 * `sinks` are the ops the launch's expansion counted as sinks, after its argument folding.
 */
export const liveTaint = (input: {
  readonly disposition: CodeModeDisposition;
  readonly call: TaintCall;
  readonly sinks: ReadonlySet<string>;
  readonly readsUntrusted: boolean;
  readonly unrestricted: boolean;
  readonly approvalNever: boolean;
}): CodeModeDisposition =>
  input.disposition === "allow" &&
  input.readsUntrusted &&
  !input.unrestricted &&
  input.sinks.has(input.call.op.op) &&
  isTaintSink(input.call)
    ? input.approvalNever
      ? "deny"
      : "ask"
    : input.disposition;

/** Full access on agy, bypass on Claude: the modes the taint rule leaves alone. */
export const taintUnrestricted = (input: {
  readonly provider: CodeModeProvider;
  readonly runtimeMode: string;
  readonly liveMode: string;
}): boolean =>
  input.provider === "claude"
    ? input.liveMode === "bypassPermissions"
    : input.runtimeMode === "full-access";
