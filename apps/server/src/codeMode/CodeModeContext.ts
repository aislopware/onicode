import type { ExecId, RunId, ThreadId } from "@onicode/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import type { RunCodeGrant } from "@onicode/provider-core/server/CodeModeGrants";

import type { McpThreadInvocationScope } from "../mcp/McpInvocationContext.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";

/** Mapped from `ProviderInstance.driverKind` at the `run_code` entry. */
export type CodeModeProvider = "claude" | "antigravity";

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
  readonly scope: McpThreadInvocationScope;
  /** The consumed grant; absent on the grant-less path. */
  readonly grant?: Pick<RunCodeGrant, "source" | "approvedPushDigests"> | undefined;
}
