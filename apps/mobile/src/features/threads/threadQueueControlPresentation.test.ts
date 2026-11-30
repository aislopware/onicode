import { ComposerContextId } from "@onicode/contracts";
import { formatAssistantCitationHref } from "@onicode/shared/assistantCitations";
import { formatComposerContextReference } from "@onicode/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadQueueRowControls } from "./threadQueueControlPresentation";

describe("threadQueueControlPresentation", () => {
  it.each([
    { busy: false, isEditing: false, expected: true },
    { busy: true, isEditing: false, expected: false },
    { busy: false, isEditing: true, expected: false },
    { busy: false, isEditing: false, awaitsCompaction: true, expected: false },
  ])(
    "gates sending a queued message with $busy busy, $isEditing editing, $awaitsCompaction held for compaction",
    ({ busy, isEditing, awaitsCompaction, expected }) => {
      const controls = resolveThreadQueueRowControls({
        awaitsCompaction,
        busy,
        isEditing,
        canPromoteToSteer: false,
        canSendNow: true,
        text: "Queued message",
      });

      expect(controls.canSend).toBe(expected);
    },
  );

  it("shows an assistant quote as its quoted text", () => {
    const href = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment:test" as never,
      threadId: "thread:test" as never,
      messageId: "message:assistant" as never,
      text: "Retry the sync after the lock clears.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
    });
    const controls = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      text: `[Assistant quote](${href}) Can we add a backoff here?`,
    });

    expect(controls.displayText).toBe(
      "Retry the sync after the lock clears. Can we add a backoff here?",
    );
    expect(controls.displaySegments).toEqual([
      { kind: "citation", key: 0, label: "Retry the sync after the lock clears." },
      { kind: "text", text: " Can we add a backoff here?" },
    ]);

    const commentedHref = formatAssistantCitationHref({
      version: 1,
      environmentId: "environment:test" as never,
      threadId: "thread:test" as never,
      messageId: "message:assistant" as never,
      text: "Retry the sync after the lock clears.",
      start: 0,
      end: 37,
      prefix: "",
      suffix: "",
      comment: "Too eager",
    });
    const commented = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      text: `Look at [Assistant quote](${commentedHref}) and fix it`,
    });

    expect(commented.displaySegments).toEqual([
      { kind: "text", text: "Look at " },
      { kind: "citation", key: 8, label: "Too eager" },
      { kind: "text", text: " and fix it" },
    ]);
    expect(commented.displayText).toBe("Look at Too eager and fix it");
  });

  it("shows context chips by their labels", () => {
    const environment = formatComposerContextReference({
      kind: "environment",
      contextId: ComposerContextId.make("environment_mac"),
      label: "MacBook",
    });
    const file = formatComposerContextReference({
      kind: "file",
      contextId: ComposerContextId.make("report"),
      label: "report.pdf",
    });
    const image = formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("screenshot"),
      label: "screenshot.png",
    });

    expect(
      resolveThreadQueueRowControls({
        busy: false,
        canPromoteToSteer: true,
        canSendNow: false,
        text: `Check ${environment} for ${file} ${image} `,
      }).displayText,
    ).toBe("Check MacBook for report.pdf screenshot.png");
  });

  it("keeps the row already open in the composer from being reopened or steered", () => {
    const editing = resolveThreadQueueRowControls({
      busy: false,
      canPromoteToSteer: true,
      canSendNow: false,
      isEditing: true,
      text: "Being edited",
    });

    expect(editing.isEditing).toBe(true);
    expect(editing.canEdit).toBe(false);
    expect(editing.canSend).toBe(false);
    expect(editing.canDismiss).toBe(true);
  });
});
