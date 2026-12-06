// @effect-diagnostics nodeBuiltinImport:off - pure path helpers shared by services and static modules.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type { ThreadId } from "@onicode/contracts";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";

/** Lower-cased segments can collide, so a short hash of the id keeps each thread's dir its own. */
export const codeModeThreadSegment = (threadId: ThreadId | string) => {
  const hash = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 10);
  return `${toSafeThreadAttachmentSegment(threadId) ?? "thread"}-${hash}`;
};

export const codeModeRoots = (stateDir: string) => ({
  docs: NodePath.join(stateDir, "code-mode-docs"),
  spills: NodePath.join(stateDir, "code-mode-spills"),
  media: NodePath.join(stateDir, "code-mode-media"),
  /** Per thread: the typings of the user's own MCP servers that scripts call (step 4). */
  mcpDocs: NodePath.join(stateDir, "code-mode-mcp-docs"),
  typecheck: NodePath.join(stateDir, "code-mode-typecheck"),
  withdrawals: NodePath.join(stateDir, "code-mode-withdrawn.json"),
});

export const codeModeThreadDirs = (stateDir: string, threadId: ThreadId | string) => {
  const roots = codeModeRoots(stateDir);
  const segment = codeModeThreadSegment(threadId);
  return {
    spills: NodePath.join(roots.spills, segment),
    media: NodePath.join(roots.media, segment),
    mcpDocs: NodePath.join(roots.mcpDocs, segment),
  };
};
