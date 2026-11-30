import { describe, expect, it } from "vite-plus/test";

import { resolveComposerSendPresentation, resolveComposerSubmit } from "./composerSendPresentation";

const idle = {
  editingQueuedMessage: false,
  running: false,
  canSteer: false,
  followUpBehavior: "queue",
  deliveryDeferred: false,
} as const;

describe("resolveComposerSendPresentation", () => {
  it("shows the outbox action when delivery is deferred", () => {
    const presentation = resolveComposerSendPresentation({ ...idle, deliveryDeferred: true });
    expect(presentation.label).toBe("Queue");
    expect(presentation.icon).toBe("tray.and.arrow.up");
    expect(resolveComposerSendPresentation(idle).icon).toBe("arrow.up");
  });

  it("never promises steering the provider cannot do", () => {
    const presentation = resolveComposerSendPresentation({
      ...idle,
      running: true,
      canSteer: false,
      followUpBehavior: "steer",
    });

    expect(presentation.label).toBe("Queue");
    expect(presentation.action).toBe("queue");
    expect(presentation.alternate).toBeNull();
    expect(presentation.offersFollowUpChoice).toBe(false);
  });
});

describe("resolveComposerSubmit", () => {
  const empty = {
    alternate: true,
    presentation: { alternate: "steer" },
    hasContent: false,
    held: false,
    canSteerNext: true,
  } as const;

  it.each([
    ["steers the next queued message from an empty composer", empty, { kind: "steer-next" }],
    [
      "sends typed text with the alternate action",
      { ...empty, hasContent: true },
      { kind: "send", followUp: "steer" },
    ],
    ["leaves a held send alone", { ...empty, held: true }, { kind: "send", followUp: "steer" }],
    [
      "sends with the default action without the alternate chord",
      { ...empty, alternate: false, hasContent: true },
      { kind: "send", followUp: undefined },
    ],
    [
      "does not steer from an empty composer without the alternate chord",
      { ...empty, alternate: false },
      { kind: "send", followUp: undefined },
    ],
    [
      "queues with the alternate chord when steering is the default",
      { ...empty, presentation: { alternate: "queue" } },
      { kind: "send", followUp: "queue" },
    ],
    [
      "sends with the default action when there is no alternate",
      { ...empty, presentation: { alternate: null }, hasContent: true },
      { kind: "send", followUp: undefined },
    ],
    [
      "sends normally when the screen gives no steer-next handler",
      { ...empty, canSteerNext: false },
      { kind: "send", followUp: "steer" },
    ],
  ] as const)("%s", (_name, input, expected) => {
    expect(resolveComposerSubmit(input)).toEqual(expected);
  });
});
