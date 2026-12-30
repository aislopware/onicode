import { describe, expect, it } from "@effect/vitest";

import type { EnvironmentId, ThreadId } from "@onicode/contracts/baseSchemas";
import { PushActivityState, PushNotification } from "@onicode/contracts/pushGateway";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { AgentAwarenessPhase, AgentAwarenessState } from "./agentAwareness.ts";
import {
  PUSH_TERMINAL_DISPLAY_MS,
  pushActivityCounts,
  pushActivityIdentity,
  pushActivityState,
  pushAlertKind,
  pushNotificationForState,
} from "./pushActivity.ts";

const decodeActivityState = Schema.decodeUnknownOption(PushActivityState);
const decodeNotification = Schema.decodeUnknownOption(PushNotification);
const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW + offsetMs));

const agent = (
  id: string,
  phase: AgentAwarenessPhase,
  updatedAt = at(0),
  threadTitle = `Thread ${id}`,
): AgentAwarenessState => ({
  environmentId: "env-1" as EnvironmentId,
  threadId: id as ThreadId,
  projectTitle: "onicode",
  threadTitle,
  phase,
  headline: "",
  modelTitle: "fable",
  updatedAt,
  deepLink: `/threads/env-1/${id}`,
});

const activity = (states: ReadonlyArray<AgentAwarenessState>, nowMs = NOW) =>
  pushActivityState({ title: "mac-mini", states, nowMs });

describe("pushActivityState", () => {
  it("orders by what needs someone, then work still going, then results that can wait", () => {
    const result = activity([
      agent("running", "running", at(-1_000)),
      agent("done", "completed", at(-60_000)),
      agent("approval", "waiting_for_approval", at(-5_000)),
      agent("failed", "failed", at(-2_000)),
      agent("stale", "stale", at(0)),
    ]);

    expect(result?.state.activities.map((row) => row.threadId)).toEqual([
      "approval",
      "failed",
      "running",
      "stale",
      "done",
    ]);
    expect(result?.state.activeCount).toBe(3);
    expect(result?.state.attentionCount).toBe(1);
    expect(result?.state.subtitle).toBe("1 needs you · 2 working");
    expect(result?.expiresAt).toBeUndefined();
  });

  it("distinguishes attention and working counts in subtitle and preserves count invariants", () => {
    expect(activity([agent("a", "waiting_for_approval")])?.state.subtitle).toBe(
      "1 agent needs you",
    );
    expect(
      activity([agent("a", "waiting_for_approval"), agent("b", "waiting_for_input")])?.state
        .subtitle,
    ).toBe("2 agents need you");
    expect(
      activity([
        agent("a", "waiting_for_approval"),
        agent("b", "waiting_for_input"),
        agent("c", "running"),
      ])?.state.subtitle,
    ).toBe("2 need you · 1 working");
    expect(activity([agent("c", "running")])?.state.subtitle).toBe("1 agent working");
    expect(activity([agent("c", "running"), agent("d", "starting")])?.state.subtitle).toBe(
      "2 agents working",
    );

    const phases: ReadonlyArray<AgentAwarenessPhase> = [
      "starting",
      "running",
      "waiting_for_approval",
      "waiting_for_input",
      "completed",
      "failed",
    ];
    for (let mask = 1; mask < 1 << phases.length; mask += 1) {
      const states = phases.flatMap((phase, index) =>
        (mask & (1 << index)) !== 0 ? [agent(`t-${index}`, phase)] : [],
      );
      const res = activity(states);
      expect(res).not.toBeNull();
      const s = res!.state;
      const expectedAttention = states.filter(
        (item) => item.phase === "waiting_for_approval" || item.phase === "waiting_for_input",
      ).length;
      const expectedWorking = states.filter(
        (item) => item.phase === "starting" || item.phase === "running",
      ).length;
      const expectedFailed = states.filter((item) => item.phase === "failed").length;
      const expectedDone = states.filter((item) => item.phase === "completed").length;
      expect(s.activeCount).toBe(expectedAttention + expectedWorking);
      expect(s.attentionCount).toBe(expectedAttention);
      expect(s.failedCount).toBe(expectedFailed);
      expect(s.doneCount).toBe(expectedDone);
      expect(s.activeCount - (s.attentionCount ?? 0)).toBe(expectedWorking);
      expect(decodeActivityState(s)._tag).toBe("Some");
    }
  });

  it("keeps working agents in place while they take turns", () => {
    const first = activity([agent("a", "running", at(-9_000)), agent("b", "starting", at(0))]);
    const second = activity([agent("a", "running", at(0)), agent("b", "running", at(-9_000))]);

    expect(first?.state.activities.map((row) => row.threadId)).toEqual(["a", "b"]);
    expect(second?.state.activities.map((row) => row.threadId)).toEqual(["a", "b"]);
  });

  it("keeps finished work for a while, then shows nothing", () => {
    const finished = [agent("done", "completed", at(-60_000))];

    const shown = activity(finished);
    expect(shown?.state.activeCount).toBe(0);
    expect(shown?.state.subtitle).toBe("Agent work completed");
    expect(shown?.state.updatedAt).toBe(at(0));
    expect(shown?.expiresAt).toBe(NOW - 60_000 + PUSH_TERMINAL_DISPLAY_MS);
    expect(shown?.nextRefreshAt).toBe(NOW - 60_000 + PUSH_TERMINAL_DISPLAY_MS);

    expect(activity(finished, NOW + PUSH_TERMINAL_DISPLAY_MS)).toBeNull();
    expect(activity([])).toBeNull();
    // A result someone has opened waits for no one.
    expect(activity(finished.map((state) => ({ ...state, seen: true as const })))).toBeNull();
  });

  it("tracks the earliest finished row in nextRefreshAt separately from card-level expiresAt", () => {
    // While another thread is running, card expiresAt is unset, but the finished row expires at +15m.
    const withActive = activity([
      agent("running", "running", at(0)),
      agent("done-old", "completed", at(-10 * 60_000)),
    ]);
    expect(withActive?.expiresAt).toBeUndefined();
    expect(withActive?.nextRefreshAt).toBe(NOW - 10 * 60_000 + PUSH_TERMINAL_DISPLAY_MS);

    // With two finished threads, card expiresAt tracks the newest while nextRefreshAt wakes on the oldest.
    const twoDone = activity([
      agent("done-old", "completed", at(-14 * 60_000)),
      agent("done-new", "completed", at(-1 * 60_000)),
    ]);
    expect(twoDone?.expiresAt).toBe(NOW - 1 * 60_000 + PUSH_TERMINAL_DISPLAY_MS);
    expect(twoDone?.nextRefreshAt).toBe(NOW - 14 * 60_000 + PUSH_TERMINAL_DISPLAY_MS);
  });

  it("always fits the gateway's schema", () => {
    const titles = ["   ", "界".repeat(400), "🧑‍💻".repeat(70), `${"a".repeat(118)}😀b`];
    const states = Array.from({ length: 9 }, (_, index) =>
      agent(`t${index}`, "running", at(-index), titles[index] ?? "Thread"),
    );
    const result = activity(states);

    expect(decodeActivityState(result?.state)._tag).toBe("Some");
    expect(result?.state.activeCount).toBe(9);
    expect(result?.state.activities).toHaveLength(5);
    // The limit counts UTF-16 units, and a cut must not leave half an emoji.
    expect(result?.state.activities[3]?.threadTitle).toBe(`${"a".repeat(118)}…`);
    expect(result?.state.activities[2]?.threadTitle).toBe(`${"🧑‍💻".repeat(23)}…`);
  });

  it("counts a thread it cannot link to without showing it", () => {
    const delegated = `thread:delegated-task:${"x".repeat(120)}`;
    const unlinkable = "y".repeat(400);
    const result = activity([
      agent(delegated, "running", at(-1)),
      agent(unlinkable, "waiting_for_approval", at(0)),
    ]);

    expect(decodeActivityState(result?.state)._tag).toBe("Some");
    expect(result?.state.activities.map((row) => row.threadId)).toEqual([delegated]);
    expect(result?.state.activeCount).toBe(2);
    expect(pushNotificationForState(agent(unlinkable, "failed"), "digest")).toBeNull();
    expect(
      decodeNotification(
        pushNotificationForState(agent(delegated, "failed", at(0), "🧑‍💻".repeat(70)), "digest"),
      )._tag,
    ).toBe("Some");
  });

  it("has the same identity when only timestamps moved", () => {
    const before = activity([agent("a", "running", at(-9_000))]);
    const after = activity([agent("a", "running", at(0))]);
    const changed = activity([agent("a", "waiting_for_input", at(0))]);

    expect(pushActivityIdentity(after!.state)).toBe(pushActivityIdentity(before!.state));
    expect(pushActivityIdentity(changed!.state)).not.toBe(pushActivityIdentity(before!.state));
    expect(pushActivityIdentity(null)).not.toBe(pushActivityIdentity(before!.state));
  });

  it("has the same counts until an agent starts, stops, swaps, or changes phase", () => {
    const counts = (states: ReadonlyArray<AgentAwarenessState>) =>
      pushActivityCounts(activity(states)?.state ?? null);
    const before = counts([agent("a", "running"), agent("b", "running")]);

    // Pure title rename stays non-urgent.
    expect(counts([agent("a", "running", at(0), "Renamed"), agent("b", "running")])).toBe(before);
    // Connecting -> Working and swapping one working thread for another are urgent state changes.
    expect(counts([agent("a", "running"), agent("b", "starting")])).not.toBe(before);
    expect(counts([agent("a", "running"), agent("c", "running")])).not.toBe(before);
    expect(counts([agent("a", "running"), agent("b", "running"), agent("c", "starting")])).not.toBe(
      before,
    );
    const asking = counts([agent("a", "running"), agent("b", "waiting_for_input")]);
    expect(asking).not.toBe(before);
    // One thread stops waiting as another starts: the numbers hold, and the card must still move.
    expect(counts([agent("a", "waiting_for_input"), agent("b", "running")])).not.toBe(asking);
    expect(counts([agent("a", "running"), agent("b", "waiting_for_approval")])).not.toBe(asking);
    expect(counts([agent("a", "running"), agent("b", "completed")])).not.toBe(before);
    // More agents than rows: the count is all that tells the sixth from the seventh.
    const many = (length: number, phase: AgentAwarenessPhase) =>
      Array.from({ length }, (_, index) => agent(`${phase}${index}`, phase));
    expect(counts(many(7, "running"))).not.toBe(counts(many(6, "running")));
    const crowded = [
      ...many(4, "running"),
      ...many(3, "completed"),
      agent("failed", "failed"),
      agent("input", "waiting_for_input"),
    ];
    expect(activity(crowded)?.state).toMatchObject({
      activeCount: 5,
      attentionCount: 1,
      failedCount: 1,
      doneCount: 3,
    });
    expect(activity(crowded)?.state.activities).toHaveLength(5);
    expect(counts([...crowded, agent("late", "completed")])).not.toBe(counts(crowded));
  });
});

describe("pushAlertKind", () => {
  const kind = (
    previous: AgentAwarenessPhase | null,
    next: AgentAwarenessPhase,
    endedAgoMs: number | null = 1_000,
  ) =>
    pushAlertKind({
      previous,
      next,
      endedAtMs: endedAgoMs === null ? null : NOW - endedAgoMs,
      nowMs: NOW,
    });

  it.each([
    ["running", "waiting_for_approval", "approval"],
    [null, "waiting_for_input", "input"],
    ["waiting_for_approval", "waiting_for_input", "input"],
    ["running", "completed", "completion"],
    ["waiting_for_approval", "failed", "failure"],
    // A run short enough that nothing was shown before it ended.
    [null, "completed", "completion"],
    ["waiting_for_approval", "waiting_for_approval", null],
    ["waiting_for_approval", "running", null],
    ["starting", "running", null],
    ["completed", "failed", null],
  ] as const)("%s to %s alerts %s", (previous, next, expected) => {
    expect(kind(previous, next)).toBe(expected);
  });

  it("stays quiet about a result that did not just happen", () => {
    expect(kind(null, "completed", 3 * 60_000)).toBeNull();
    expect(kind("running", "failed", null)).toBeNull();
  });

  it("alerts on a new terminal run even when the previous known state was also terminal", () => {
    expect(
      pushAlertKind({
        previous: "completed",
        next: "completed",
        runChanged: true,
        endedAtMs: NOW - 1_000,
        nowMs: NOW,
      }),
    ).toBe("completion");
    expect(
      pushAlertKind({
        previous: "completed",
        next: "failed",
        runChanged: true,
        endedAtMs: NOW - 1_000,
        nowMs: NOW,
      }),
    ).toBe("failure");
    expect(
      pushAlertKind({
        previous: "completed",
        next: "completed",
        runChanged: true,
        endedAtMs: NOW - 3 * 60_000,
        nowMs: NOW,
      }),
    ).toBeNull();
  });

  it("alerts on a new attention request id even when the phase stays waiting_for_approval or waiting_for_input", () => {
    expect(
      pushAlertKind({
        previous: "waiting_for_approval",
        next: "waiting_for_approval",
        requestChanged: true,
        endedAtMs: null,
        nowMs: NOW,
      }),
    ).toBe("approval");
    expect(
      pushAlertKind({
        previous: "waiting_for_input",
        next: "waiting_for_input",
        requestChanged: true,
        endedAtMs: null,
        nowMs: NOW,
      }),
    ).toBe("input");
    expect(
      pushAlertKind({
        previous: "waiting_for_approval",
        next: "waiting_for_approval",
        requestChanged: false,
        endedAtMs: null,
        nowMs: NOW,
      }),
    ).toBeNull();
  });
});
