import { describe, expect, it } from "@effect/vitest";
import {
  PUSH_ACTIVITY_MAX_ROWS,
  PushMessage,
  type PushActivityState,
  type PushNotification,
} from "@onicode/contracts/pushGateway";
import * as Schema from "effect/Schema";

import { utf8 } from "./bytes.ts";
import { apnsLiveActivityRequest, apnsNotificationRequest, fcmRequest } from "./payloads.ts";

// The contract caps text by character, and these characters take three bytes each.
const wide = (length: number) => "界".repeat(length);
const id = (length: number) => "t".repeat(length);
const link = `/${id(767)}`;

const notification: PushNotification = {
  id: id(43),
  title: wide(120),
  body: wide(240),
  environmentId: id(128),
  threadId: id(384),
  deepLink: link,
};
const state: PushActivityState = {
  title: wide(120),
  subtitle: wide(120),
  activeCount: PUSH_ACTIVITY_MAX_ROWS,
  updatedAt: "2026-11-12T00:00:00.000Z",
  activities: Array.from({ length: PUSH_ACTIVITY_MAX_ROWS }, (_, index) => ({
    environmentId: id(128),
    threadId: `${index}${id(383)}`,
    projectTitle: wide(120),
    threadTitle: wide(120),
    modelTitle: wide(120),
    phase: "running" as const,
    status: wide(40),
    updatedAt: "2026-11-12T00:00:00.000Z",
    deepLink: link,
  })),
};
const bytes = (value: unknown) => utf8(JSON.stringify(value)).byteLength;
const isMessage = Schema.is(PushMessage);

describe("push payloads at the contract's limits", () => {
  it("is the largest message an environment may send", () => {
    expect(
      isMessage({
        deviceId: id(128),
        environmentId: id(128),
        notification,
        activity: { state },
      }),
    ).toBe(true);
  });

  it("fits the longest alert in APNs whole", () => {
    const { payload } = apnsNotificationRequest({ notification, collapseId: "id", nowSeconds: 0 });
    expect(bytes(payload)).toBeLessThanOrEqual(4096);
    expect(payload).toMatchObject({
      aps: { alert: { title: notification.title, body: notification.body } },
      body: { threadId: notification.threadId, deepLink: link },
    });
  });

  it.each(["start", "update"] as const)(
    "shortens text, then drops the last rows, to fit a Live Activity %s",
    (event) => {
      const { payload } = apnsLiveActivityRequest({
        event,
        environmentId: id(128),
        state,
        alert: { title: wide(120), body: wide(120) },
        nowSeconds: 0,
      });
      expect(bytes(payload)).toBeLessThanOrEqual(4096);
      const shown = JSON.parse(
        (payload as { aps: { "content-state": { props: string } } }).aps["content-state"].props,
      ) as PushActivityState;
      // Ids and links cannot shrink, so the first rows survive whole and the rest go.
      expect(shown.activities.length).toBeGreaterThan(0);
      expect(shown.activities.length).toBeLessThan(PUSH_ACTIVITY_MAX_ROWS);
      expect(shown.activities[0]).toMatchObject({ threadId: `0${id(383)}`, deepLink: link });
      expect(shown.activeCount).toBe(PUSH_ACTIVITY_MAX_ROWS);
    },
  );

  it("sends a Live Activity update at once only when it is urgent", () => {
    const priority = (urgent: boolean) =>
      apnsLiveActivityRequest({
        event: "update",
        environmentId: "env-1",
        state,
        alert: null,
        urgent,
        nowSeconds: 0,
      }).priority;
    expect(priority(false)).toBe("5");
    expect(priority(true)).toBe("10");
  });

  it("includes valid empty content-state and immediate dismissal-date when ending with null state", () => {
    const request = apnsLiveActivityRequest({
      event: "end",
      environmentId: "env-1",
      state: null,
      alert: null,
      collapseId: "collapse-env-1",
      timestampSeconds: 1_700_000_042,
      nowSeconds: 1_700_000_040,
    });
    expect(request.priority).toBe("10");
    expect(request.collapseId).toBe("collapse-env-1");
    const aps = (request.payload as { aps: Record<string, unknown> }).aps;
    expect(aps.event).toBe("end");
    expect(aps.timestamp).toBe(1_700_000_042);
    expect(aps["dismissal-date"]).toBe(1_700_000_042);
    const contentState = aps["content-state"] as { name: string; props: string };
    expect(contentState.name).toBe("AgentActivity");
    expect(JSON.parse(contentState.props)).toEqual({
      environmentId: "env-1",
      title: "Onicode",
      subtitle: "",
      activeCount: 0,
      attentionCount: 0,
      failedCount: 0,
      doneCount: 0,
      updatedAt: "2023-11-14T22:14:02.000Z",
      activities: [],
    });
  });

  it("counts every agent for Android, from the rows when the environment sends no counts", () => {
    const data = (counts: Partial<PushActivityState>) =>
      fcmRequest({
        deviceId: "device",
        environmentId: "env-1",
        notification: undefined,
        activity: {
          state: {
            ...state,
            ...counts,
            activities: state.activities.map((row, index) => ({
              ...row,
              phase: index === 0 ? "waiting_for_input" : index === 1 ? "failed" : "completed",
            })),
          },
        },
        nowMillis: 0,
      }).data;

    expect(data({ attentionCount: 6, failedCount: 7, doneCount: 8 })).toMatchObject({
      activity_attention_count: "6",
      activity_failed_count: "7",
      activity_done_count: "8",
    });
    expect(data({})).toMatchObject({
      activity_attention_count: "1",
      activity_failed_count: "1",
      activity_done_count: "3",
    });
  });

  it("shortens text to fit FCM without touching ids or links", () => {
    const { data } = fcmRequest({
      deviceId: id(128),
      environmentId: id(128),
      notification,
      activity: { state },
      nowMillis: 0,
    });
    expect(bytes(data)).toBeLessThanOrEqual(3800);
    expect(data).toMatchObject({
      alert_id: notification.id,
      alert_path: link,
      activity_path: link,
      alert_title: expect.stringMatching(/^界+…$/),
    });
    expect(Object.keys(data).filter((key) => key.startsWith("activity_line_"))).toHaveLength(
      PUSH_ACTIVITY_MAX_ROWS,
    );
  });

  // PushMessage must remain a closed, bounded contract so untrusted environments cannot smuggle
  // arbitrary APNs/FCM payload fields through the gateway.
  it("contains no open Record, Unknown, Any, Declaration, or empty Object pass-through fields in PushMessage AST", () => {
    const visited = new Set<unknown>();
    const violations: Array<string> = [];
    const walk = (node: unknown, path: string): void => {
      if (!node || typeof node !== "object" || visited.has(node)) return;
      visited.add(node);
      const ast = node as Record<string, unknown>;
      const tag = typeof ast._tag === "string" ? ast._tag : undefined;
      if (tag === "Unknown" || tag === "Any" || tag === "ObjectKeyword" || tag === "Declaration") {
        violations.push(`${path}: ${tag}`);
      }
      if (tag === "Objects") {
        if (Array.isArray(ast.indexSignatures) && ast.indexSignatures.length > 0) {
          violations.push(`${path}: open index signature`);
        }
        if (Array.isArray(ast.propertySignatures) && ast.propertySignatures.length === 0) {
          violations.push(`${path}: empty object schema`);
        }
      }
      if (tag === "Suspend" && typeof ast.thunk === "function") {
        walk((ast.thunk as () => unknown)(), `${path}.thunk()`);
      }
      for (const [key, value] of Object.entries(ast)) {
        if (key === "annotations") continue;
        if (Array.isArray(value)) {
          value.forEach((item, index) => walk(item, `${path}.${key}[${index}]`));
        } else if (value && typeof value === "object") {
          walk(value, `${path}.${key}`);
        }
      }
    };
    walk(PushMessage.ast, "PushMessage");
    expect(violations).toEqual([]);
  });
});
