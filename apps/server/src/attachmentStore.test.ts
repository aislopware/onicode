// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
  createPendingAttachmentId,
  parseAttachmentUuid,
  planAttachmentClaim,
  parseThreadSegmentFromAttachmentId,
  sweepStalePendingAttachments,
  threadHtmlRenderAttachmentIds,
} from "./attachmentStore.ts";

describe("attachmentStore", () => {
  it("derives stable attachment ids for idempotent message retries", () => {
    const first = createDeterministicAttachmentId("thread-1", "message-1:0");
    const retry = createDeterministicAttachmentId("thread-1", "message-1:0");
    const next = createDeterministicAttachmentId("thread-1", "message-1:1");

    expect(first).toBe(retry);
    expect(next).not.toBe(first);
    expect(first && parseThreadSegmentFromAttachmentId(first)).toBe("thread-1");
  });

  it("gives a queued edit's new image its own id instead of an earlier image's", () => {
    const imageA = new Uint8Array([1, 2, 3]);
    const imageB = new Uint8Array([4, 5, 6]);
    const sent = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const retried = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageA),
    );
    const edited = createDeterministicAttachmentId(
      "thread-1",
      chatAttachmentStableKey("message-1", 0, imageB),
    );

    expect(retried).toBe(sent);
    expect(edited).not.toBe(sent);
  });

  it("keeps deterministic ids distinct when sanitized thread segments collide", () => {
    const dotted = createDeterministicAttachmentId("thread.a", "message-1:0");
    const dashed = createDeterministicAttachmentId("thread-a", "message-1:0");

    expect(dotted).toBeTruthy();
    expect(dashed).toBeTruthy();
    expect(dotted).not.toBe(dashed);
    expect(dotted && parseThreadSegmentFromAttachmentId(dotted)).toBe("thread-a");
    expect(dashed && parseThreadSegmentFromAttachmentId(dashed)).toBe("thread-a");
  });

  it("parses exact thread segments from attachment ids without prefix collisions", () => {
    const fooId = "foo-00000000-0000-4000-8000-000000000001";
    const fooBarId = "foo-bar-00000000-0000-4000-8000-000000000002";

    expect(parseThreadSegmentFromAttachmentId(fooId)).toBe("foo");
    expect(parseThreadSegmentFromAttachmentId(fooBarId)).toBe("foo-bar");
  });

  it("reserves the pending attachment segment", () => {
    const pendingId = createPendingAttachmentId();
    expect(parseThreadSegmentFromAttachmentId(pendingId)).toBe("pending");
    expect(parseAttachmentUuid(pendingId)).toMatch(/^[a-f0-9-]{36}$/);
    expect(parseThreadSegmentFromAttachmentId(createAttachmentId("pending")!)).toBe("_pending");
    expect(parseThreadSegmentFromAttachmentId(createAttachmentId("pending_thread")!)).toBe(
      "pending_thread",
    );
  });

  it("plans pending attachment claims with direct filename lookups", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "onicode-attachment-claim-"),
    );
    try {
      const uuid = "00000000-0000-4000-8000-000000000001";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      NodeFS.writeFileSync(pendingPath, Buffer.from("pixels"));

      const claim = planAttachmentClaim({
        attachmentsDir,
        threadId: "thread-1",
        attachmentId: `pending-${uuid}`,
      });
      expect(claim).toMatchObject({
        ok: true,
        currentPath: pendingPath,
      });
      if (!claim.ok) {
        return;
      }
      expect(parseThreadSegmentFromAttachmentId(claim.finalId)).toBe("thread-1");
      expect(parseAttachmentUuid(claim.finalId)).not.toBe(uuid);
      expect(claim.finalPath).toBe(NodePath.join(attachmentsDir, `${claim.finalId}.png`));
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("rejects thread-owned attachments even when thread segments collide", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "onicode-attachment-ownership-"),
    );
    try {
      const attachmentId = "a-b-00000000-0000-4000-8000-000000000003";
      NodeFS.writeFileSync(NodePath.join(attachmentsDir, `${attachmentId}.png`), "pixels");

      expect(planAttachmentClaim({ attachmentsDir, threadId: "a b", attachmentId })).toEqual({
        ok: false,
        reason: "attachment must be a pending upload",
      });
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("removes expired pending and partial files without touching thread attachments", () => {
    const attachmentsDir = NodeFS.mkdtempSync(
      NodePath.join(NodeOS.tmpdir(), "onicode-attachment-sweep-"),
    );
    try {
      const now = 1_800_000_000_000;
      const oldTimeSeconds = (now - 2 * 24 * 60 * 60 * 1000) / 1000;
      const uuid = "00000000-0000-4000-8000-000000000002";
      const pendingPath = NodePath.join(attachmentsDir, `pending-${uuid}.png`);
      const pendingFilePath = NodePath.join(attachmentsDir, `pending-${uuid}-pdf.pdf`);
      const sidecarPath = `${pendingFilePath}.txt`;
      const versionedSidecarPath = `${pendingFilePath}.v2.txt`;
      const threadPath = NodePath.join(attachmentsDir, `thread-1-${uuid}.png`);
      const partialPath = NodePath.join(attachmentsDir, `${uuid}.part`);
      for (const filePath of [
        pendingPath,
        pendingFilePath,
        sidecarPath,
        versionedSidecarPath,
        threadPath,
        partialPath,
      ]) {
        NodeFS.writeFileSync(filePath, Buffer.from("pixels"));
        NodeFS.utimesSync(filePath, oldTimeSeconds, oldTimeSeconds);
      }

      expect(sweepStalePendingAttachments({ attachmentsDir, nowMs: now })).toEqual({ deleted: 5 });
      expect(NodeFS.existsSync(pendingPath)).toBe(false);
      expect(NodeFS.existsSync(pendingFilePath)).toBe(false);
      expect(NodeFS.existsSync(sidecarPath)).toBe(false);
      expect(NodeFS.existsSync(versionedSidecarPath)).toBe(false);
      expect(NodeFS.existsSync(partialPath)).toBe(false);
      expect(NodeFS.existsSync(threadPath)).toBe(true);
    } finally {
      NodeFS.rmSync(attachmentsDir, { recursive: true, force: true });
    }
  });
});

describe("threadHtmlRenderAttachmentIds", () => {
  it("returns pages this thread published and skips other threads' and failed calls", () => {
    const own = createAttachmentId("thread-a", "html")!;
    const other = createAttachmentId("thread-b", "html")!;
    const render = (attachmentId: string, extra = {}) => ({
      toolName: "mcp__onicode__html_render",
      output: [
        {
          type: "text",
          text: JSON.stringify({ htmlRender: { attachmentId, title: "x", height: 300 }, ...extra }),
        },
      ],
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        render(own),
        render(other),
        render(createAttachmentId("thread-a", "html")!, { isError: true }),
        { toolName: "mcp__onicode__html_preview", output: render(own).output },
      ]),
    ).toEqual([own]);
  });

  it("includes pages an OpenCode Code Mode execute script returned", () => {
    const own = createAttachmentId("thread-a", "html")!;
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        {
          toolName: "execute",
          output: JSON.stringify({
            htmlRender: { attachmentId: own, title: "x", height: 300 },
            message: "Shown to the reader above your reply.",
          }),
        },
      ]),
    ).toEqual([own]);
  });

  it("includes this thread's run_code images, with or without their data", () => {
    const own = createAttachmentId("thread-a", "png")!;
    const kept = createAttachmentId("thread-a", "png")!;
    const other = createAttachmentId("thread-b", "png")!;
    const image = (attachmentId: string, data?: string) => ({
      type: "image",
      mimeType: "image/png",
      attachmentId,
      ...(data === undefined ? {} : { data }),
    });
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        {
          toolName: "mcp__onicode__run_code",
          output: [
            { type: "text", text: '{"ok":true,"execId":"e1"}' },
            image(own),
            image(kept, "AAAA"),
            image(other),
          ],
        },
      ]),
    ).toEqual([own, kept]);
  });

  it("includes captured MCP App documents from any tool, and a script's beside its page", () => {
    const app = createAttachmentId("thread-a", "html")!;
    const page = createAttachmentId("thread-a", "html")!;
    const scriptApp = createAttachmentId("thread-a", "html")!;
    const reference = (attachmentId: string) => ({
      attachmentId,
      server: "weather",
      tool: "get_weather",
      resourceUri: "ui://weather/dashboard",
    });
    const returned = { htmlRender: { attachmentId: page, title: "x", height: 300 } };
    expect(
      threadHtmlRenderAttachmentIds("thread-a", [
        {
          toolName: "weather.get_weather",
          output: { oniMcpApp: reference(app), result: { content: [] } },
        },
        {
          toolName: "mcp__onicode__run_code",
          output: {
            content: [
              {
                type: "text",
                text: `[ok · 0.10 s · exec-1]\n${JSON.stringify(returned, null, 2)}`,
              },
            ],
            _meta: {
              "io.onicode/runCode": {
                ok: true,
                execId: "exec-1",
                returned: true,
                mcpApp: { oniMcpApp: reference(scriptApp) },
              },
            },
          },
        },
      ]),
    ).toEqual([app, page, scriptApp]);
  });
});
