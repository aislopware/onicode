// oxlint-disable effecttsgo/node-builtin-import -- pure path helpers shared by services and static modules.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { ThreadId } from "@onicode/contracts";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";

/** Compact 16-char hash keeps spill/doc paths short and avoids mid-UUID truncation typos. */
export const codeModeThreadSegment = (threadId: ThreadId | string) =>
  NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 16);

/** Pre-shortening segment kept for live-thread compatibility across upgrades and orphan sweeps. */
export const legacyCodeModeThreadSegment = (threadId: ThreadId | string) => {
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 10);
  return `${toSafeThreadAttachmentSegment(threadId) ?? "thread"}-${hash}`;
};

/** Compact 8-char hash keeps spill/log filenames short while avoiding collisions across restarts. */
export const codeModeExecTag = (execId: string) =>
  NodeCrypto.createHash("sha256").update(execId).digest("hex").slice(0, 8);

export const codeModeRoots = (stateDir: string) => ({
  docs: NodePath.join(stateDir, "code-mode-docs"),
  spills: NodePath.join(stateDir, "code-mode-spills"),
  media: NodePath.join(stateDir, "code-mode-media"),
  /** Per thread: the typings of the user's own MCP servers that scripts call (step 4). */
  mcpDocs: NodePath.join(stateDir, "code-mode-mcp-docs"),
});

/** In a thread's `mcpDocs`: each listed server's tool names, which `Object.keys(mcp.<server>)` reads. */
export const MCP_TOOLS_FILE = "tools.json";

/**
 * What older builds wrote and nothing reads now: the pre-run type check's copy of the typings,
 * the list of withdrawn provider versions, and the npm module cache of the QuickJS runtime.
 */
export const codeModeOldBuildPaths = (paths: {
  readonly stateDir: string;
  readonly cacheDir: string;
}) => [
  NodePath.join(paths.stateDir, "code-mode-typecheck"),
  NodePath.join(paths.stateDir, "code-mode-withdrawn.json"),
  NodePath.join(paths.cacheDir, "code-mode-npm"),
];

export const codeModeThreadDirs = (stateDir: string, threadId: ThreadId | string) => {
  const roots = codeModeRoots(stateDir);
  const segment = codeModeThreadSegment(threadId);
  return {
    spills: NodePath.join(roots.spills, segment),
    media: NodePath.join(roots.media, segment),
    mcpDocs: NodePath.join(roots.mcpDocs, segment),
  };
};

export const legacyCodeModeThreadDirs = (stateDir: string, threadId: ThreadId | string) => {
  const roots = codeModeRoots(stateDir);
  const segment = legacyCodeModeThreadSegment(threadId);
  return {
    spills: NodePath.join(roots.spills, segment),
    media: NodePath.join(roots.media, segment),
    mcpDocs: NodePath.join(roots.mcpDocs, segment),
  };
};
