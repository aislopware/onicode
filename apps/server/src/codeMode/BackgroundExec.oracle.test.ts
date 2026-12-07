// Stateful DST oracle for Onicode-owned background execs (spec-later §1.7): interleaved stop,
// detach, completion and restart give each exec exactly one terminal outcome, at most one wake,
// and no wake after a user stop.
import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";

import {
  type ExecStop,
  type History,
  type Outcomes,
  type ExecRecord,
  type Reply,
  runBackgroundExecHistory,
  type Slot,
  SLOTS,
  type SlotOutcome,
  type Step,
} from "./backgroundExecOracleDriver.ts";

interface Expected {
  readonly outcomes: Outcomes;
  /** Slots a user stopped (item Stop, thread Stop or delete) while they ran. */
  readonly userStopped: ReadonlyArray<Slot>;
  readonly reached: ReadonlyArray<string>;
}

/** Stops whose `exec:` item the Orchestrator ends itself, or whose rows are gone: no record. */
const UNRECORDED: ReadonlySet<string> = new Set(["stop", "delete"]);
const USER_STOPS: ReadonlySet<string> = new Set(["stop", "delete"]);

interface ModelSlot {
  launched: boolean;
  live: boolean;
  /** Foreground until launched in or detached to the background. */
  background: boolean;
  reply: Reply | null;
  records: Array<ExecRecord>;
  userStopped: boolean;
}

const referenceModel = (history: History): Expected => {
  const slots: { [slot in Slot]: ModelSlot } = {
    0: {
      launched: false,
      live: false,
      background: false,
      reply: null,
      records: [],
      userStopped: false,
    },
    1: {
      launched: false,
      live: false,
      background: false,
      reply: null,
      records: [],
      userStopped: false,
    },
  };
  const reached = new Set<string>();

  const end = (slot: ModelSlot, how: { readonly ok: boolean } | { readonly stop: string }) => {
    slot.live = false;
    if ("ok" in how) {
      if (slot.background) {
        slot.records.push(how.ok ? "completed" : "failed");
        reached.add(slot.reply === "detached" ? "detached-woke" : "background-woke");
      } else {
        slot.reply = how.ok ? "ok" : "failed";
        reached.add("foreground-result");
      }
      return;
    }
    if (USER_STOPS.has(how.stop)) slot.userStopped = true;
    if (!slot.background) {
      slot.reply = "failed";
      reached.add("foreground-stopped");
    } else if (UNRECORDED.has(how.stop)) {
      reached.add("background-user-stopped");
    } else {
      slot.records.push("cancelled");
      reached.add("background-cancelled");
    }
  };

  let restarted = false;
  for (const step of history.steps) {
    if (step.op === "restart") {
      for (const slot of Object.values(slots)) {
        if (slot.live && !slot.background) slot.reply = "interrupted";
        if (slot.live) reached.add("restart-with-live-exec");
        slot.live = false;
      }
      restarted = true;
      break;
    }
    if (step.op === "thread") {
      for (const slot of Object.values(slots)) if (slot.live) end(slot, { stop: step.cause });
      continue;
    }
    if (step.op === "interrupt") {
      for (const slot of Object.values(slots)) {
        if (slot.live && !slot.background) end(slot, { stop: "stop" });
        else if (slot.live) reached.add("interrupt-spares-background");
      }
      continue;
    }
    const slot = slots[step.slot];
    switch (step.op) {
      case "launch":
        if (slot.launched) break;
        slot.launched = true;
        slot.live = true;
        slot.background = step.background;
        if (step.background) {
          slot.reply = "running";
          slot.records.push("started");
        }
        break;
      case "finish":
        if (slot.live) end(slot, { ok: step.ok });
        else if (slot.launched) reached.add("finish-after-end");
        break;
      case "stop":
        if (slot.live) end(slot, { stop: step.cause });
        else if (slot.launched) reached.add("stop-after-end");
        break;
      case "detach":
        if (!slot.launched) break;
        if (slot.live && !slot.background) {
          slot.background = true;
          slot.reply = "detached";
          slot.records.push("started");
          reached.add("detached");
        } else {
          reached.add("detach-no-op");
        }
        break;
    }
  }
  if (!restarted) {
    for (const slot of Object.values(slots)) if (slot.live) end(slot, { ok: true });
  }
  const outcome = (slot: ModelSlot): SlotOutcome => ({ reply: slot.reply, records: slot.records });
  return {
    outcomes: { 0: outcome(slots[0]), 1: outcome(slots[1]) },
    userStopped: SLOTS.filter((slot) => slots[slot].userStopped),
    reached: [...reached],
  };
};

const slotArb = fc.constantFrom<Slot>(...SLOTS);
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant("launch" as const),
      slot: slotArb,
      background: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ op: fc.constant("finish" as const), slot: slotArb, ok: fc.boolean() }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      op: fc.constant("stop" as const),
      slot: slotArb,
      cause: fc.constantFrom<ExecStop>("stop", "exec_stop", "rollback", "code_mode_off"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      op: fc.constant("thread" as const),
      cause: fc.constantFrom("archive" as const, "delete" as const),
    }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("interrupt" as const) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("detach" as const), slot: slotArb }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("restart" as const) }) },
);
const historyArb: fc.Arbitrary<History> = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 12 }),
});

const WAKES: ReadonlySet<ExecRecord> = new Set(["completed", "failed"]);
const TERMINAL: ReadonlySet<ExecRecord> = new Set(["completed", "failed", "cancelled"]);

oracleProperty({
  id: "code-mode.background-exec.lifecycle",
  owns: [
    "src/codeMode/HubExecControl.ts#make",
    "src/codeMode/CodeModeExecLauncher.ts#make",
    "src/codeMode/CodeModeExecLauncher.ts#watcherOutcome",
  ],
  law: {
    statement:
      "For every interleaving of launch (foreground or background), completion, failure, per-exec stop, thread archive/delete, run interrupt, deadline detach and restart over two execs of one thread: each exec records at most one terminal end (completed, failed or cancelled) after its started record, wakes the model at most once, never wakes after a user stop (item Stop, thread Stop, delete) or a restart, and its run_code reply and records match the independent reference model.",
    authority: "spec-later.md §1.4 and §1.7; canon 42–50",
    limits:
      "Two execs stay under the background slot caps (queueing has its own HubExecControl tests); the deadline detach is driven through HubExecControl.detach, as the launcher's watchdog does.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 60,
    fixedSeeds: [42, 1337],
    bases: 1,
    states: [
      "background-woke",
      "background-cancelled",
      "background-user-stopped",
      "foreground-result",
      "foreground-stopped",
      "detached",
      "detached-woke",
      "detach-no-op",
      "stop-after-end",
      "finish-after-end",
      "interrupt-spares-background",
      "restart-with-live-exec",
    ],
    constructed: [
      {
        name: "detach-then-wake-and-user-stop",
        enters: [
          "foreground-result",
          "detached",
          "detached-woke",
          "stop-after-end",
          "detach-no-op",
        ],
        build: (): History => ({
          steps: [
            { op: "launch", slot: 0, background: false },
            { op: "finish", slot: 0, ok: true },
            { op: "launch", slot: 1, background: false },
            { op: "detach", slot: 1 },
            { op: "detach", slot: 1 },
            { op: "finish", slot: 1, ok: false },
            { op: "stop", slot: 1, cause: "stop" },
          ],
        }),
      },
      {
        name: "background-stops-and-interrupt",
        enters: [
          "foreground-stopped",
          "interrupt-spares-background",
          "background-user-stopped",
          "finish-after-end",
        ],
        build: (): History => ({
          steps: [
            { op: "launch", slot: 0, background: true },
            { op: "launch", slot: 1, background: false },
            { op: "interrupt" },
            { op: "stop", slot: 0, cause: "stop" },
            { op: "finish", slot: 0, ok: true },
          ],
        }),
      },
      {
        name: "cancelled-then-archive",
        enters: ["background-cancelled", "background-woke"],
        build: (): History => ({
          steps: [
            { op: "launch", slot: 0, background: true },
            { op: "stop", slot: 0, cause: "exec_stop" },
            { op: "launch", slot: 1, background: true },
            { op: "finish", slot: 1, ok: true },
            { op: "thread", cause: "archive" },
          ],
        }),
      },
      {
        name: "restart-mid-run",
        enters: ["detached", "restart-with-live-exec"],
        build: (): History => ({
          steps: [
            { op: "launch", slot: 0, background: false },
            { op: "detach", slot: 0 },
            { op: "launch", slot: 1, background: false },
            { op: "restart" },
            { op: "finish", slot: 0, ok: true },
          ],
        }),
      },
    ],
  },
  model: (history) => referenceModel(history),
  reached: (_history, _trace, expected) => expected.reached,
  driver: async (history, observe) => {
    try {
      observe("outcomes", await runBackgroundExecHistory(history));
    } catch (error) {
      observe("error", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    }
  },
  check: (_history, observations, expected) => {
    const errorObs = observations.find((obs) => obs.checkpoint === "error");
    if (errorObs !== undefined) {
      return violation(
        "error",
        `background exec history threw: ${String(errorObs.value)}`,
        "no-throw",
      );
    }
    const actual = observations.find((obs) => obs.checkpoint === "outcomes")?.value as
      | Outcomes
      | undefined;
    if (actual === undefined)
      return violation("outcomes", "missing outcomes observation", "outcomes-present");
    for (const slot of SLOTS) {
      const records = actual[slot].records;
      const wakes = records.filter((record) => WAKES.has(record)).length;
      const terminal = records.filter((record) => TERMINAL.has(record)).length;
      const mismatch =
        differs(
          "outcomes",
          "at-most-one-wake",
          wakes <= 1,
          true,
          `slot ${slot} woke ${wakes} times`,
        ) ??
        differs(
          "outcomes",
          "one-terminal-record",
          terminal <= 1,
          true,
          `slot ${slot}: ${records.join(", ")}`,
        ) ??
        differs(
          "outcomes",
          "no-wake-after-user-stop",
          expected.userStopped.includes(slot) ? wakes : 0,
          0,
          `slot ${slot} woke after a user stop`,
        ) ??
        differs("outcomes", "exec-outcome", actual[slot], expected.outcomes[slot], `slot ${slot}`);
      if (mismatch !== undefined) return mismatch;
    }
    return pass;
  },
  calibrations: [
    {
      name: "rejects-a-second-wake",
      law: "at-most-one-wake",
      history: { constructed: "detach-then-wake-and-user-stop" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "outcomes") return obs;
          const outcomes = obs.value as Outcomes;
          return {
            ...obs,
            value: {
              ...outcomes,
              0: { ...outcomes[0], records: ["started", "completed", "failed"] },
            },
          };
        }),
    },
    {
      name: "rejects-a-wake-after-user-stop",
      law: "no-wake-after-user-stop",
      history: { constructed: "background-stops-and-interrupt" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "outcomes") return obs;
          const outcomes = obs.value as Outcomes;
          return {
            ...obs,
            value: { ...outcomes, 0: { ...outcomes[0], records: ["started", "completed"] } },
          };
        }),
    },
    {
      name: "rejects-a-lost-cancel-record",
      law: "exec-outcome",
      history: { constructed: "cancelled-then-archive" },
      corrupt: (trace) =>
        trace.map((obs) => {
          if (obs.checkpoint !== "outcomes") return obs;
          const outcomes = obs.value as Outcomes;
          return { ...obs, value: { ...outcomes, 0: { ...outcomes[0], records: ["started"] } } };
        }),
    },
  ],
});
