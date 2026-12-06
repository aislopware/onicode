import type { ExecId, RunId, ThreadId } from "@onicode/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import type { RunCodeGrant } from "@onicode/provider-core/server/CodeModeGrants";
import type { McpProviderSessionConfig } from "@onicode/provider-core/server/mcpSession";

import type { McpCapability, McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";

/**
 * Mapped from `ProviderInstance.driverKind` at the `run_code` entry. Every provider without its own
 * boundary (tier 2) is `generic`: Onicode's runtime mode decides and Onicode's own card asks.
 */
export type CodeModeProvider = "claude" | "antigravity" | "generic";

/**
 * Synchronous per-exec cells, read live by every call. `HubExecControl` is the only writer of
 * `background` (detach) and `capabilities` (narrowing); `tainted` only ever goes false → true.
 */
export interface ExecCells {
  readonly background: { value: boolean };
  readonly capabilities: { value: ReadonlySet<McpCapability> };
  readonly tainted: { value: boolean };
}

export const makeCells = (input: {
  readonly background: boolean;
  readonly capabilities: ReadonlySet<McpCapability>;
}): ExecCells => ({
  background: { value: input.background },
  capabilities: { value: input.capabilities },
  tainted: { value: false },
});

/** The `ExecContext` readers over one exec's cells. */
export const cellReaders = (cells: ExecCells) => ({
  isBackground: () => cells.background.value,
  capabilities: () => cells.capabilities.value,
  markTainted: () => {
    cells.tainted.value = true;
  },
});

/** Everything an op of one exec runs under. Built once, at the `run_code` entry. */
export interface ExecContext {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly provider: CodeModeProvider;
  readonly cwd: string;
  readonly extraRoots: ReadonlyArray<string>;
  readonly policy: ProviderAdapterV2RuntimePolicy;
  readonly manifest: Manifest;
  /** Every op name the boundary expansion produced; the gate admits only these. */
  readonly admitted: ReadonlySet<string>;
  /** The manifest has a taint source (§2.5), so the live re-check applies the taint rule. */
  readonly readsUntrusted: boolean;
  /** The ops the expansion counts as taint sinks, after its argument folding (§2.5). */
  readonly sinks: ReadonlySet<string>;
  /** Captured at entry; inner calls run under it plus `codeExec`. */
  readonly scope: McpThreadInvocationScope;
  /** The thread's code-mode browser at entry, for `browser.*` once its provider session ended. */
  readonly browserUse?: McpProviderSessionConfig["browserUse"];
  /** The consumed grant; absent on the grant-less path. */
  readonly grant?:
    | Pick<RunCodeGrant, "source" | "approvedPushDigests" | "dispositions">
    | undefined;
  /** Read live: a deadline detach flips it mid-exec. */
  readonly isBackground: () => boolean;
  /** The exec's effective capabilities: the launch set, only ever narrowed by newer credentials. */
  readonly capabilities: () => ReadonlySet<McpCapability>;
  /** The taint latch the background wake reads. */
  readonly markTainted: () => void;
}

/** What an exec's inner calls run under: the entry scope, its live capabilities and `codeExec`. */
export const innerCallScope = (ctx: ExecContext): McpThreadInvocationScope => ({
  ...ctx.scope,
  capabilities: ctx.capabilities(),
  codeExec: { execId: ctx.execId },
});
