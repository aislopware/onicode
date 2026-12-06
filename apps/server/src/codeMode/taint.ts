import type { CodeModeDisposition, OpAccess } from "@onicode/contracts";
import { isLocalLoopbackHost } from "@onicode/shared/hostClassification";

import type { CodeModeProvider } from "./CodeModeContext.ts";

export const FETCH_READ_OP = "oni.fetch.read";
export const FETCH_WRITE_OP = "oni.fetch.write";

/** `localhost`, `127.x` or `[::1]` as written in the URL: the only hosts that may reach loopback. */
export const isLoopbackLiteralUrl = (url: string): boolean =>
  URL.canParse(url) && isLocalLoopbackHost(new URL(url).hostname);

export interface TaintOp {
  readonly op: string;
  readonly access: OpAccess;
  /** Reads content someone other than the user wrote. */
  readonly taintSource?: boolean | undefined;
  /** Publishes where someone other than the user reads it. */
  readonly publishSink?: boolean | undefined;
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

/** A remote fetch of either method answers with someone else's text, as the runtime latch says. */
export const isTaintSource = (entry: TaintCall) =>
  entry.op.taintSource === true ||
  ((entry.op.op === FETCH_READ_OP || entry.op.op === FETCH_WRITE_OP) && offLoopback(entry));

const isTaintSink = (entry: TaintCall) =>
  entry.op.publishSink === true || (entry.op.op === FETCH_WRITE_OP && offLoopback(entry));

const isSource = isTaintSource;
const isSink = isTaintSink;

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
  const sources = input.entries.filter(isSource);
  const sinks = input.entries.filter(isSink);
  // A lone remote write is both, but its answer cannot feed its own request.
  const alone = sources.length === 1 && sinks.length === 1 && sources[0] === sinks[0];
  if (sources.length === 0 || sinks.length === 0 || alone || input.unrestricted) {
    return { entries: input.entries };
  }
  const raised: CodeModeDisposition = input.approvalNever ? "deny" : "ask";
  return {
    entries: input.entries.map((entry) =>
      isSink(entry) && entry.disposition === "allow" ? { ...entry, disposition: raised } : entry,
    ),
    taint: { sources: labels(sources), sinks: labels(sinks) },
  };
};

/**
 * The same rule for one call of a background exec judged against the live mode: when its
 * manifest reads untrusted content, an `allow` for a sink becomes what a fresh boundary gives.
 */
export const liveTaint = (input: {
  readonly disposition: CodeModeDisposition;
  readonly call: TaintCall;
  readonly readsUntrusted: boolean;
  readonly unrestricted: boolean;
  readonly approvalNever: boolean;
}): CodeModeDisposition =>
  input.disposition === "allow" &&
  input.readsUntrusted &&
  !input.unrestricted &&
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
