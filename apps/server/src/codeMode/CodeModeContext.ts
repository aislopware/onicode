import type { ExecId, RunId, ThreadId } from "@onicode/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import type { McpProviderSessionConfig } from "@onicode/provider-core/server/mcpSession";
import * as Context from "effect/Context";

import type { McpCapability, McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";

/**
 * Mapped from `ProviderInstance.driverKind` at the `run_code` entry. Every provider without its own
 * boundary (tier 2) is `generic`: Onicode's runtime mode decides and Onicode's own card asks.
 */
export type CodeModeProvider = "claude" | "antigravity" | "generic";

/**
 * Synchronous per-exec cells, read live by every call. `HubExecControl` is the only writer of
 * `background` (detach) and `capabilities` (narrowing).
 */
export interface ExecCells {
  readonly background: { value: boolean };
  readonly capabilities: { value: ReadonlySet<McpCapability> };
}

export const makeCells = (input: {
  readonly background: boolean;
  readonly capabilities: ReadonlySet<McpCapability>;
}): ExecCells => ({
  background: { value: input.background },
  capabilities: { value: input.capabilities },
});

/**
 * Set on one script call's fiber; the runner flips it when the script aborts that call. An abort
 * interrupts only the call, so what the call opened (a card) closes itself instead of waiting for
 * the exec's end.
 */
export class ScriptCallAbort extends Context.Reference<{ aborted: boolean } | undefined>(
  "onicode/codeMode/ScriptCallAbort",
  { defaultValue: () => undefined },
) {}

/**
 * Set on one script call's fiber by `CodeModeRunner`; ops can attach a one-line stderr note
 * without wrapping or mutating the op's pure return value.
 */
export class ScriptCallNote extends Context.Reference<{ note?: string | undefined } | undefined>(
  "onicode/codeMode/ScriptCallNote",
  { defaultValue: () => undefined },
) {}

/** The `ExecContext` readers over one exec's cells. */
export const cellReaders = (cells: ExecCells) => ({
  isBackground: () => cells.background.value,
  capabilities: () => cells.capabilities.value,
});

/** Everything an op of one exec runs under. Built once, at the `run_code` entry. */
export interface ExecContext {
  readonly execId: ExecId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  /** Provider native tool-use id when known (e.g. Claude `_meta["claudecode/toolUseId"]`). */
  readonly toolUseId?: string | undefined;
  /** Short hash of the script source for disambiguating parallel calls when `toolUseId` is absent. */
  readonly codeHash?: string | undefined;
  readonly provider: CodeModeProvider;
  readonly cwd: string;
  readonly extraRoots: ReadonlyArray<string>;
  readonly policy: ProviderAdapterV2RuntimePolicy;
  /** What the script's process sees: the provider's shell environment minus Onicode's own keys. */
  readonly env: Readonly<Record<string, string>>;
  /** Captured at entry; inner calls run under it plus `codeExec`. */
  readonly scope: McpThreadInvocationScope;
  /** The thread's code-mode browser at entry, for `browser.*` once its provider session ended. */
  readonly browserUse?: McpProviderSessionConfig["browserUse"];
  /** Read live: a deadline detach flips it mid-exec. */
  readonly isBackground: () => boolean;
  /** The exec's effective capabilities: the launch set, only ever narrowed by newer credentials. */
  readonly capabilities: () => ReadonlySet<McpCapability>;
}

/** What an exec's inner calls run under: the entry scope, its live capabilities and `codeExec`. */
export const innerCallScope = (ctx: ExecContext): McpThreadInvocationScope => ({
  ...ctx.scope,
  capabilities: ctx.capabilities(),
  codeExec: { execId: ctx.execId },
});
