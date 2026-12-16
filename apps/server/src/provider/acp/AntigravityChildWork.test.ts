import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { extractMcpToolCallIdentity } from "@onicode/provider-acp/server/runtimeModel";
import { runCodeItemStatus } from "@onicode/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravitySubagentLaunches,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityChildrenWorkState,
  readAntigravityChildWork,
  readAntigravityDetachedChildrenAtWork,
  readAntigravityIdleHold,
  readAntigravityPendingCompaction,
  readAntigravityPendingReply,
  readAntigravityPromptBackgroundActivity,
  readAntigravitySubagentTranscript,
  transcriptToSubagentEntries,
} from "./AntigravityChildWork.ts";
import { sanitizeAntigravityToolPayload } from "./AntigravityProtocol.ts";
import {
  autoApproved,
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  plannerStep,
  ROOT,
  transcriptLines,
} from "./AntigravityChildWork.testkit.ts";

const read = (
  profileDirectory: string,
  nativeTaskId: string,
  launch: { readonly title: string | null; readonly prompt: string } = {
    title: null,
    prompt: "Readme check",
  },
  siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }> = [],
) =>
  readAntigravityChildWork({
    profileDirectory,
    rootSessionId: ROOT,
    nativeTaskId,
    launch,
    siblings,
  });

// Shapes as agy 1.5.25 writes them when a server restart or the user's Stop ends a detached child.
const STOPPED_AT = "2026-12-06T23:14:17.452478Z";
const BEFORE_STOP = "2026-12-06T23:14:10Z";
const stopNotice = (reason: string) => ({
  id: "stop-notice",
  recipient: ROOT,
  sender: "system",
  priority: "MESSAGE_PRIORITY_LOW",
  timestamp: STOPPED_AT,
  content: `[Notice] All your subagents and background tasks have been stopped due to ${reason}. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.`,
});
const launchStep = {
  step_index: 0,
  source: "SYSTEM",
  type: "SYSTEM_MESSAGE",
  status: "DONE",
  created_at: "2026-12-06T23:13:53Z",
  content: "Run the task in the background and wait for it.",
};
const taskWake = {
  id: "task-wake",
  sender: `${CHILD}/task-2`,
  recipient: CHILD,
  priority: "MESSAGE_PRIORITY_HIGH",
  timestamp: "2026-12-06T23:14:10.120Z",
  content: "Background task task-2 finished.",
};
type StoppedCase = {
  readonly name: string;
  readonly reason: string;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
};
// One row per stopped child seen live; per-shape checks missed each of them.
const STOPPED_CASES: ReadonlyArray<StoppedCase> = [
  {
    name: "a response waiting on the background task the stop killed",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: BEFORE_STOP },
    // agy reports the killed task after the notice, at low priority, without waking the child.
    childMessages: [
      {
        id: "task-killed",
        sender: `${CHILD}/task-2`,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_LOW",
        timestamp: "2026-12-06T23:14:17.467040Z",
        content: "Background task task-2 was stopped.",
      },
    ],
    unread: ["task-killed"],
  },
  {
    name: "a tool call the stop cut off",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "GENERIC", status: "CANCELED", created_at: BEFORE_STOP },
  },
  {
    name: "a response the stop cut off",
    reason: "user force cancellation",
    lastStep: {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      created_at: BEFORE_STOP,
    },
  },
  {
    name: "a dequeued wake it never answered",
    reason: "server restart",
    lastStep: {
      step_index: 1,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: BEFORE_STOP,
      content: `<SYSTEM_MESSAGE>[Message] sender=${CHILD}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Background task task-2 finished.</SYSTEM_MESSAGE>`,
    },
    childMessages: [taskWake],
  },
];

/** A detached child launched by ROOT as `call_child`, with the given transcript tail and inboxes. */
const detachedChildProfile = (input: {
  readonly swarm?: boolean;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
  readonly parentMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-stopped-" });
    const write = (segments: ReadonlyArray<string>, body: string) => {
      const file = path.join(profile, "antigravity-acp", "brain", ...segments);
      return fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, body)));
    };
    yield* write(
      [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
      JSON.stringify({
        conversationId: CHILD,
        subagentDescriptor: { typeName: "self", role: "self" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
    );
    if (input.swarm) {
      yield* write(
        [ROOT, ".system_generated", "swarm", "members.json"],
        JSON.stringify({
          members: { monitor: { conversation_id: CHILD, phase: "RUNNING", wake_mode: "working" } },
        }),
      );
    }
    const childMessages = [
      {
        id: "launch",
        sender: ROOT,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-06T23:13:53.264Z",
        content: launchStep.content,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            toolCall: {
              id: "call_child",
              name: input.swarm ? "swarm" : "invoke_subagent",
              argumentsJson: JSON.stringify(
                input.swarm
                  ? { action: "add", name: "monitor", brief: launchStep.content }
                  : { Role: "self", Prompt: launchStep.content },
              ),
            },
          },
        },
      },
      ...(input.childMessages ?? []),
    ];
    for (const message of childMessages) {
      yield* write(
        [CHILD, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    const unread = new Set(input.unread ?? []);
    yield* write(
      [CHILD, ".system_generated", "messages", "read.json"],
      JSON.stringify(
        Object.fromEntries(
          childMessages.map((message) => [String(message.id), !unread.has(String(message.id))]),
        ),
      ),
    );
    yield* write(
      [CHILD, ".system_generated", "logs", "transcript.jsonl"],
      [launchStep, input.lastStep].map((step) => `${JSON.stringify(step)}\n`).join(""),
    );
    for (const message of input.parentMessages ?? []) {
      yield* write(
        [ROOT, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    return profile;
  });

/** The child's launch call ids each reader still counts as at work. */
const childAtWork = (profileDirectory: string) =>
  Effect.all([
    readAntigravityChildrenAtWork({
      profileDirectory,
      rootSessionId: ROOT,
      toolCallIds: ["call_child"],
    }).pipe(Effect.map((report) => report.atWork)),
    readAntigravityDetachedChildrenAtWork({ profileDirectory, rootSessionId: ROOT }).pipe(
      Effect.map((children) => children.map((child) => child.nativeTaskId)),
    ),
  ]);
const AT_WORK = [["call_child"], ["call_child"]];
const STOPPED = [[], []];

it.layer(NodeServices.layer)("readAntigravityChildWork", (it) => {
  it.effect("follows an auto-approved call id through its planner step to the record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const [child, ...rest] = yield* read(profile, `${ROOT}:1`);
      expect(rest).toEqual([]);
      expect(child).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      // The launch envelope repeats the prompt shown above, so the steps start with the child's work.
      expect(child?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "view_file",
        "2: child read marker 4242",
        "marker 4242 found",
      ]);
      expect(child?.steps?.[0]?.toolCalls[0]?.input).toBe('{"AbsolutePath":"/project/README.md"}');
    }),
  );

  it.effect("needs proof that the call id belongs to the parent's record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          ...autoApproved(logUri),
          [5, 15, plannerStep(["call-b", "call-c"])],
          [
            6,
            127,
            invokeStep({ callId: "call-b", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            7,
            127,
            invokeStep({ callId: "call-c", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      // Another session's id, a step that is not the planner call, and parallel calls that share one id.
      expect(yield* read(profile, `00000000-0000-4000-8000-000000000000:1`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:2`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:5`)).toEqual([]);
    }),
  );

  it.effect("matches a permission-prompt call by its launch text, only when unique", () =>
    Effect.gen(function* () {
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const long = { role: "Long Reader", prompt: `Read this:\n🚀${"x".repeat(7_999)}` };
      // A role's leading byte order mark is part of its text.
      const marked = { role: "\uFEFFMarked", prompt: "Check the mark" };
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            8,
            127,
            invokeStep({ callId: "w", launches: [long], children: [{ id: CHILD, logUri }] }),
          ],
          [
            10,
            127,
            invokeStep({ callId: "v", launches: [marked], children: [{ id: CHILD, logUri }] }),
          ],
          [
            4,
            127,
            invokeStep({ callId: "y", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
          [
            6,
            127,
            invokeStep({ callId: "z", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const matched = yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]));
      expect(matched.map((child) => child.role)).toEqual([LAUNCH.role]);
      // Onicode knows a second batch with this text that the agent has not recorded yet.
      const twin = { nativeTaskId: "f00d", ...describeAntigravitySubagentLaunches([LAUNCH]) };
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]), [twin]),
      ).toEqual([]);
      // Onicode stores the launch from the bounded tool payload, which keeps only a long prompt's tail.
      const stored = antigravitySubagentLaunches(
        sanitizeAntigravityToolPayload({ Subagents: [{ Role: long.role, Prompt: long.prompt }] }),
      );
      const longMatch = yield* read(profile, opaque, describeAntigravitySubagentLaunches(stored!));
      expect(longMatch.map((child) => child.prompt)).toEqual([long.prompt]);
      const savedLaunch = {
        title: long.role,
        prompt: `[Earlier output truncated]\n\n\uDE80${"x".repeat(7_999)}`,
      };
      expect((yield* read(profile, opaque, savedLaunch)).map((child) => child.prompt)).toEqual([
        long.prompt,
      ]);
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([marked])),
      ).toHaveLength(1);
      expect(yield* read(profile, opaque, { title: "Marked", prompt: marked.prompt })).toEqual([]);
      expect(yield* read(profile, opaque, describeAntigravitySubagentLaunches([other]))).toEqual(
        [],
      );
      expect(yield* read(profile, opaque, { title: null, prompt: "Readme check" })).toEqual([]);
    }),
  );

  it.effect("leaves an auto-approved batch's record out of a launch-text match", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      expect(yield* read(profile, opaque, launch)).toHaveLength(1);
      // An earlier auto-approved batch stored no launch text, but its planner step claims the record.
      const auto = {
        nativeTaskId: `${ROOT}:1`,
        title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
        prompt: "",
      };
      expect(yield* read(profile, opaque, launch, [auto])).toEqual([]);
      // A sibling that cannot be ruled out refuses the match: its planner step is unreadable,
      // or it is a permission batch whose launch text is missing or cut.
      for (const sibling of [
        { ...auto, nativeTaskId: `${ROOT}:99` },
        { nativeTaskId: "0ld", title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE, prompt: "Running" },
        // Its stored launch was cut, so it may be this same launch.
        { nativeTaskId: "cut", title: LAUNCH.role, prompt: "[Earlier output truncated]\n\nmarker" },
        { nativeTaskId: "cut", title: "[Earlier output truncated]\n\nReader", prompt: "x" },
        { nativeTaskId: "cut", title: null, prompt: "[Earlier output truncated]\n\nx" },
      ]) {
        expect(yield* read(profile, opaque, launch, [sibling])).toEqual([]);
      }
      // A cut prompt under different roles is another launch.
      const other = {
        nativeTaskId: "cut",
        title: "Test Runner",
        prompt: "[Earlier output truncated]\n\nx",
      };
      expect(yield* read(profile, opaque, launch, [other])).toHaveLength(1);
    }),
  );

  it.effect("reads no transcript outside the child's own profile path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-outside-" });
      const secret = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(secret, JSON.stringify(transcriptLines[3]) + "\n");
      const named = yield* makeProfile({
        steps: () => autoApproved(NodeURL.pathToFileURL(secret).href),
      });
      const [namedChild] = yield* read(named.profile, `${ROOT}:1`);
      expect(namedChild?.role).toBe(LAUNCH.role);
      expect(namedChild?.steps).toBeNull();

      const linked = yield* makeProfile({ steps: autoApproved });
      yield* fs.remove(linked.transcriptPath);
      yield* fs.symlink(secret, linked.transcriptPath);
      const [linkedChild] = yield* read(linked.profile, `${ROOT}:1`);
      expect(linkedChild?.steps).toBeNull();
    }),
  );

  it.effect("reads only the tail of a large transcript", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: `${"x".repeat(3_999)}🚀${"x".repeat(5_999)}`,
      });
      const { profile } = yield* makeProfile({
        steps: autoApproved,
        transcript: `${Array.from({ length: 40 }, () => filler).join("\n")}\n${JSON.stringify(transcriptLines[3])}\n`,
      });
      const [child] = yield* read(profile, `${ROOT}:1`);
      expect(child?.truncated).toBe(true);
      expect(child?.steps?.length).toBeLessThan(40);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
      // The cap falls inside the emoji, so its high surrogate goes too.
      expect(child?.steps?.[0]?.text).toBe(`${"x".repeat(3_999)}…`);

      const lastLine = JSON.stringify(transcriptLines[3]) + "\n";
      const step = { step_index: 2, type: "VIEW_FILE", content: "" };
      const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(step) + "\n" + lastLine);
      const firstLine = JSON.stringify({
        ...step,
        content: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2),
      });
      const aligned = yield* makeProfile({
        steps: autoApproved,
        transcript: `${filler}\n${firstLine}\n${lastLine}`,
      });
      const [alignedChild] = yield* read(aligned.profile, `${ROOT}:1`);
      expect(alignedChild).toMatchObject({
        truncated: true,
        steps: [{ index: 2 }, { index: 3 }],
      });

      const paddedLine = firstLine.padEnd(firstLine.length + Buffer.byteLength(lastLine) + 1);
      const undelimited = yield* makeProfile({
        steps: autoApproved,
        transcript: filler + paddedLine,
      });
      const [undelimitedChild] = yield* read(undelimited.profile, `${ROOT}:1`);
      expect(undelimitedChild).toMatchObject({ truncated: true, steps: [] });
    }),
  );

  it.effect("refuses links between children and sessions inside the same profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sibling = "b468c0e1d2f34a5b6c7d8e9f0a1b2c3d";
      // The record names this child's literal path, but the child directory links to a sibling.
      const linked = yield* makeProfile({ steps: autoApproved });
      const brain = path.join(linked.profile, "antigravity-acp", "brain");
      yield* fs.rename(path.join(brain, CHILD), path.join(brain, sibling));
      yield* fs.symlink(path.join(brain, sibling), path.join(brain, CHILD));
      const [child] = yield* read(linked.profile, `${ROOT}:1`);
      expect(child?.role).toBe(LAUNCH.role);
      expect(child?.steps).toBeNull();

      // This session's database links to another session's records.
      const other = yield* makeProfile({ steps: autoApproved });
      const conversations = path.join(other.profile, "antigravity-acp", "conversations");
      const peer = path.join(conversations, "00000000-0000-4000-8000-000000000000.db");
      yield* fs.rename(path.join(conversations, `${ROOT}.db`), peer);
      yield* fs.symlink(peer, path.join(conversations, `${ROOT}.db`));
      expect(yield* read(other.profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("declines a launch-text match it cannot prove unique within its scan bounds", () =>
    Effect.gen(function* () {
      const record = (callId: string, logUri: string) =>
        invokeStep({ callId, launches: [LAUNCH], children: [{ id: CHILD, logUri }] });
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const filler = (idx: number, logUri: string) =>
        [
          idx,
          127,
          invokeStep({ callId: `f${idx}`, launches: [other], children: [{ id: CHILD, logUri }] }),
        ] as const;
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const cases = [
        // More records than one open may scan.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          ...Array.from({ length: 200 }, (_, index) => filler(index + 2, logUri)),
        ],
        // An oversized record could hold an identical launch.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, new Uint8Array(1024 * 1024 + 1)] as const,
        ],
        // So could one this reader cannot decode.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, Uint8Array.from([0xff, 0xff])] as const,
        ],
      ];
      for (const steps of cases) {
        const { profile } = yield* makeProfile({ steps });
        expect(yield* read(profile, opaque, launch)).toEqual([]);
      }
    }),
  );

  it.effect("keeps the batch view for a batch over the child limit", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 17 }, () => LAUNCH),
              children: Array.from({ length: 17 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      expect(yield* read(profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("follows a detached 1.5 launch id through the child's inbox to its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-detached-" });
      const sibling = "b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const writeTranscript = (
        conversationId: string,
        lines: ReadonlyArray<Record<string, unknown>>,
      ) => {
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"),
            ),
          );
      };

      // Matches real agy 1.5.12 records (no legacy step_type=127 database row).
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "research", role: LAUNCH.role },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            stepIndex: 2,
            toolCall: {
              id: "call_11340266277043349041",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({
                TypeName: "research",
                Role: LAUNCH.role,
                Prompt: LAUNCH.prompt,
              }),
            },
          },
        },
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], { launch: true });
      yield* writeTranscript(CHILD, [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=${LAUNCH.prompt}\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "2: MAGIC_TOKEN=probe-38478-ok",
        },
      ]);

      // A second detached child without argumentsJson falls back to descriptor role + message content.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${sibling}.json`], {
        conversationId: sibling,
        subagentDescriptor: { typeName: "research", role: "Line Counter" },
      });
      yield* writeJson([sibling, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Count lines in README.md",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_22340266277043349042", name: "invoke_subagent" },
          },
        },
      });
      // A follow-up send_message must not be treated as a launch.
      yield* writeJson([sibling, ".system_generated", "messages", "followup.json"], {
        sender: ROOT,
        content: "Also check LICENSE",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_followup", name: "send_message" },
          },
        },
      });

      const [first, ...firstRest] = yield* read(profile, "call_11340266277043349041", {
        title: LAUNCH.role,
        prompt: LAUNCH.prompt,
      });
      expect(firstRest).toEqual([]);
      expect(first).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      expect(first?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "read_file",
        "2: MAGIC_TOKEN=probe-38478-ok",
      ]);
      expect(first?.steps?.[0]?.toolCalls[0]?.input).toBe('{"Path":"/project/README.md"}');

      // Missing transcript still returns the proven child with steps: null.
      const [second] = yield* read(profile, "call_22340266277043349042", {
        title: "Line Counter",
        prompt: "Count lines in README.md",
      });
      expect(second).toEqual({
        conversationId: sibling,
        role: "Line Counter",
        prompt: "Count lines in README.md",
        steps: null,
        truncated: false,
      });

      // Unknown id and send_message id return nothing.
      expect(yield* read(profile, "call_unknown")).toEqual([]);
      expect(yield* read(profile, "call_followup")).toEqual([]);

      // Another child claiming the same toolCall id makes ownership ambiguous.
      yield* writeJson([sibling, ".system_generated", "messages", "dup.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_11340266277043349041", name: "invoke_subagent" },
          },
        },
      });
      expect(yield* read(profile, "call_11340266277043349041")).toEqual([]);
    }),
  );

  it.effect("counts a detached child killed before it reported as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-killed-" });
      const killed = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, state: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state,
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);

      // agy 1.5.13 `manage_subagents(kill)` only rewrites the record's state; nothing reaches the parent's inbox.
      yield* child(CHILD, "SUBAGENT_STATE_ALIVE", "call_alive");
      yield* child(killed, "SUBAGENT_STATE_KILLED", "call_killed");

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_alive", "call_killed"],
        }),
      ).toEqual({ atWork: ["call_alive"], parked: [], ended: ["call_killed"] });
    }),
  );

  it.effect(
    "counts a detached child reported idle as no longer at work until a later message wakes it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-idle-" });
        const busy = "44444444-4444-4000-8000-444444444444";
        const followedUp = "55555555-5555-4000-8000-555555555555";
        const answered = "66666666-6666-4000-8000-666666666666";
        const queued = "77777777-7777-4000-8000-777777777777";
        const unreceipted = "99999999-9999-4000-8000-999999999999";
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };
        const inbox = (conversationId: string, name: string, message: unknown) =>
          writeJson([conversationId, ".system_generated", "messages", `${name}.json`], message);
        // agy marks each message it delivers in the inbox's read.json.
        const delivered = (conversationId: string, ...names: ReadonlyArray<string>) =>
          writeJson(
            [conversationId, ".system_generated", "messages", "read.json"],
            Object.fromEntries(names.map((name) => [name, true])),
          );
        const child = (
          conversationId: string,
          callId: string,
          timestamp?: string,
          receipts = true,
        ) =>
          Effect.all([
            writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
              conversationId,
              subagentDescriptor: { typeName: "self", role: "self" },
              state: "SUBAGENT_STATE_ALIVE",
            }),
            inbox(conversationId, "launch", {
              sender: ROOT,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp,
              content: "Reply directly with PONG. Do not call send_message.",
              sourceMetadata: {
                tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
              },
            }),
            ...(receipts ? [delivered(conversationId, "launch")] : []),
          ]);
        const followUp = (conversationId: string, timestamp: string) =>
          inbox(conversationId, "followup", {
            sender: ROOT,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp,
            content: "Now also check LICENSE",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: `followup-${conversationId}`, name: "send_message" },
              },
            },
          });
        const report = (conversationId: string, timestamp: string) =>
          inbox(ROOT, `report-${conversationId}`, {
            sender: conversationId,
            recipient: ROOT,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp,
            content: "Done.",
          });

        // Shapes as agy 1.5.19 writes them when a `self` child ends its turn without send_message:
        // the record stays ALIVE and the parent's inbox gets a `system` notice naming the child.
        yield* child(CHILD, "call_idle");
        yield* inbox(ROOT, "idle", {
          id: "idle",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          content: `Subagent ${CHILD} has gone idle. This was the subagent's most recent response: PONG`,
          sourceMetadata: {
            conversationId: CHILD,
            stepIndex: 1,
            rootConversationId: ROOT,
            contentKind: "CONTENT_KIND_CONVERSATION",
          },
        });

        // Other system notices report nobody, even one naming a child in its metadata.
        yield* child(busy, "call_busy");
        yield* inbox(ROOT, "busy-notice", {
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          content: `Subagent ${busy} is waiting on a long command.`,
          sourceMetadata: { conversationId: busy, contentKind: "CONTENT_KIND_CONVERSATION" },
        });
        yield* inbox(ROOT, "restart", {
          sender: "system",
          priority: "MESSAGE_PRIORITY_LOW",
          content: "[Notice] All your subagents and background tasks have been stopped.",
        });

        // Inboxes only grow: a follow-up after the child's report puts it back to work, until it
        // reports again. A low-priority notice wakes nothing.
        yield* child(followedUp, "call_followed_up", "2026-11-28T10:00:00.000000Z");
        yield* report(followedUp, "2026-11-28T10:00:01.500000Z");
        yield* followUp(followedUp, "2026-11-28T10:00:02.250000Z");
        yield* child(answered, "call_answered", "2026-11-28T10:00:00.000000Z");
        yield* followUp(answered, "2026-11-28T10:00:02.000000Z");
        yield* delivered(answered, "launch", "followup");
        yield* report(answered, "2026-11-28T10:00:03.000000Z");
        yield* inbox(answered, "cancelled", {
          sender: "system",
          priority: "MESSAGE_PRIORITY_LOW",
          timestamp: "2026-11-28T10:00:04.000000Z",
          content: "[Notice] Background task cancelled.",
        });
        // A follow-up sent while the child's turn ran is older than that turn's report, but agy
        // has not delivered it yet, so the child works on.
        yield* child(queued, "call_queued", "2026-11-28T10:00:00.000000Z");
        yield* followUp(queued, "2026-11-28T10:00:02.000000Z");
        yield* report(queued, "2026-11-28T10:00:03.000000Z");
        // With no read.json in the child's inbox nothing shows that follow-up queued, so the
        // later report stands rather than holding the turn open for good.
        yield* child(unreceipted, "call_unreceipted", "2026-11-28T10:00:00.000000Z", false);
        yield* followUp(unreceipted, "2026-11-28T10:00:02.000000Z");
        yield* report(unreceipted, "2026-11-28T10:00:03.000000Z");

        const atWork = yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [
            "call_idle",
            "call_busy",
            "call_followed_up",
            "call_answered",
            "call_queued",
            "call_unreceipted",
          ],
        });
        expect([...atWork.atWork].sort()).toEqual(["call_busy", "call_followed_up", "call_queued"]);
      }),
  );

  it.effect("skips a parent-inbox message it cannot decode instead of hiding every child", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-undecodable-" });
      const reported = "88888888-8888-4000-8000-888888888888";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "self", role: "self" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);
      const parentInbox = (name: string, message: unknown) =>
        writeJson([ROOT, ".system_generated", "messages", `${name}.json`], message);

      yield* child(CHILD, "call_working");
      yield* child(reported, "call_reported");
      yield* parentInbox("report", { sender: reported, content: "Done." });
      // A notice with a null conversation id, and a shape the decoder does not know.
      yield* parentInbox("null-metadata", {
        sender: "system",
        content: "Notice",
        sourceMetadata: { conversationId: null },
      });
      yield* parentInbox("unknown-shape", { sender: 5 });

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_working", "call_reported"],
        }),
      ).toEqual({ atWork: ["call_working"], parked: [], ended: [] });
    }),
  );

  it.effect("counts a reported child the parent messaged again as at work under its launch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-revived-" });
      const done = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const fromParent = (child: string, name: string, toolName: string, timestamp: string) =>
        writeJson([child, ".system_generated", "messages", `${name}.json`], {
          sender: ROOT,
          timestamp,
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: `call_${name}_${child.slice(0, 4)}`,
                name: toolName,
                argumentsJson: JSON.stringify({
                  TypeName: "self",
                  Role: LAUNCH.role,
                  Prompt: LAUNCH.prompt,
                }),
              },
            },
          },
        });
      // Shapes as agy 1.5.24 writes them: both children reported, then `send_message` woke one.
      for (const child of [CHILD, done]) {
        yield* writeJson([ROOT, ".system_generated", "subagents", `${child}.json`], {
          conversationId: child,
          subagentDescriptor: { typeName: "self", role: LAUNCH.role },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* fromParent(child, "launch", "invoke_subagent", "2026-12-04T16:17:25.315055262Z");
        yield* writeJson([ROOT, ".system_generated", "messages", `report-${child}.json`], {
          sender: child,
          timestamp: "2026-12-04T16:20:41.556634806Z",
          content: "37",
        });
      }
      yield* fromParent(CHILD, "wake", "send_message", "2026-12-04T16:21:22.949806116Z");

      const callId = `call_launch_${CHILD.slice(0, 4)}`;
      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [callId, `call_launch_${done.slice(0, 4)}`],
        }),
      ).toEqual({ atWork: [callId], parked: [], ended: [] });
      expect(
        yield* readAntigravityDetachedChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
        }),
      ).toEqual([
        {
          nativeTaskId: callId,
          childSessionId: CHILD,
          title: LAUNCH.role,
          prompt: LAUNCH.prompt,
          parked: false,
        },
      ]);
    }),
  );

  it.effect(
    "reads legacy disk-backed swarm worker transcripts and tracks working vs parked or killed members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-swarm-disk-" });
        const workerOne = "11111111-1111-4000-8000-111111111111";
        const workerTwo = "22222222-2222-4000-8000-222222222222";
        const workerKilled = "33333333-3333-4000-8000-333333333333";
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const writeWorker = (
          convId: string,
          name: string,
          callId: string,
          args: Record<string, unknown>,
          reply: string,
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({
                conversationId: convId,
                subagentDescriptor: { typeName: "self", role: `Swarm Worker (${name})` },
                state: "SUBAGENT_STATE_ALIVE",
              }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                content: `Task for ${name}`,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "swarm", argumentsJson: JSON.stringify(args) },
                  },
                },
              }),
            ),
            writeFile(
              [convId, ".system_generated", "logs", "transcript.jsonl"],
              `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: reply })}\n`,
            ),
          ]);

        const batchArgs = {
          action: "add",
          name: "shard",
          brief: "Inspect shard",
          tasks: ["First shard", "Second shard"],
        };
        yield* writeWorker(workerOne, "shard-1", "call_batch", batchArgs, "shard-1 finished");
        yield* writeWorker(workerTwo, "shard-2", "call_batch", batchArgs, "shard-2 working");
        yield* writeWorker(
          workerKilled,
          "retired",
          "call_retired",
          { action: "add", name: "retired", brief: "Old task" },
          "stopped",
        );
        // shard-2 reported once, then post_message woke it back to "working".
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "shard-2-report.json"],
          JSON.stringify({ sender: workerTwo, content: "First pass done." }),
        );
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            title: "Shard audit",
            members: {
              coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
              "shard-1": { conversation_id: workerOne, role: "worker", wake_mode: "mentions" },
              "shard-2": { conversation_id: workerTwo, role: "worker", wake_mode: "working" },
              retired: {
                conversation_id: workerKilled,
                role: "worker",
                desired_state: "KILLED",
                phase: "KILLED",
                wake_mode: "working",
              },
            },
          }),
        );

        // shard-1 is parked on mentions and retired is killed; only shard-2 keeps call_batch active,
        // its roster state outranking its earlier report.
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch", "call_retired"],
          }),
        ).toMatchObject({ atWork: ["call_batch"], parked: [], ended: ["call_retired"] });

        // Once shard-2 posts a board notification to the coordinator inbox, its live members.json
        // state (`wake_mode: "working"`) must still take precedence over historical inbox messages,
        // while a non-swarm `invoke_subagent` child that reported still drops out of atWork.
        const classicChild = "44444444-4444-4000-8000-444444444444";
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${classicChild}.json`],
          JSON.stringify({
            conversationId: classicChild,
            subagentDescriptor: { typeName: "research", role: "Classic" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* writeFile(
          [classicChild, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Classic task",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_classic", name: "invoke_subagent" },
              },
            },
          }),
        );
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "board-1.json"],
          JSON.stringify({
            sender: workerTwo,
            content: "[swarm] new board message #1",
          }),
        );
        yield* writeFile(
          [ROOT, ".system_generated", "messages", "classic-report.json"],
          JSON.stringify({
            sender: classicChild,
            content: "Finished classic task",
          }),
        );
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch", "call_retired", "call_classic"],
          }),
        ).toMatchObject({ atWork: ["call_batch"], parked: [], ended: ["call_retired"] });

        // Parking shard-2 (`anything`) or killing it removes call_batch from atWork.
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            title: "Shard audit",
            members: {
              coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
              "shard-1": { conversation_id: workerOne, role: "worker", wake_mode: "mentions" },
              "shard-2": { conversation_id: workerTwo, role: "worker", wake_mode: "anything" },
              retired: {
                conversation_id: workerKilled,
                role: "worker",
                desired_state: "KILLED",
                phase: "KILLED",
                wake_mode: "working",
              },
            },
          }),
        );
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch", "call_retired", "call_classic"],
          }),
        ).toMatchObject({ atWork: [], parked: ["call_batch"], ended: ["call_retired"] });

        const batchChildren = yield* read(profile, "call_batch");
        expect(batchChildren.map((child) => [child.role, child.prompt])).toEqual([
          ["@shard-1", "Inspect shard\n\nFirst shard"],
          ["@shard-2", "Inspect shard\n\nSecond shard"],
        ]);
        expect(batchChildren[0]?.steps?.[0]?.text).toBe("shard-1 finished");

        expect(antigravitySubagentLaunches({ action: "add", name: "w", n: 1e9 })).toHaveLength(64);
      }),
  );

  it.effect(
    "does not let swarm roster entries displace classic children or let classic inbox failures discard roster matches",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-swarm-bounds-" });
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };

        const members: Record<string, unknown> = {
          coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
        };
        const workingWorker = "00000000-0000-4000-8000-000000000001";
        for (let index = 1; index <= 64; index += 1) {
          const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
          members[`worker-${index}`] = {
            conversation_id: id,
            role: "worker",
            wake_mode: index === 1 ? "working" : "mentions",
          };
        }
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({ title: "Large roster", members }),
        );

        // Roster-only working matches work even when subagents/ does not exist.
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_worker_1"],
            childSessionIds: new Map([["call_worker_1", [workingWorker]]]),
          }),
        ).toMatchObject({ atWork: ["call_worker_1"], parked: [], ended: [] });

        // Add an active classic invoke_subagent child; 64 roster entries must not displace it.
        const classicChild = "55555555-5555-4000-8000-555555555555";
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${classicChild}.json`],
          JSON.stringify({
            conversationId: classicChild,
            subagentDescriptor: { typeName: "research", role: "Classic" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* writeFile(
          [classicChild, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Classic task",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_classic", name: "invoke_subagent" },
              },
            },
          }),
        );
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_worker_1", "call_classic"],
            childSessionIds: new Map([["call_worker_1", [workingWorker]]]),
          }),
        ).toMatchObject({ atWork: ["call_worker_1", "call_classic"], parked: [], ended: [] });

        // A malformed coordinator inbox message fails closed for classic children only,
        // without discarding already-confirmed working members from members.json.
        yield* writeFile([ROOT, ".system_generated", "messages", "corrupt.json"], "{not valid");
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_worker_1", "call_classic"],
            childSessionIds: new Map([["call_worker_1", [workingWorker]]]),
          }),
        ).toMatchObject({ atWork: ["call_worker_1"], parked: [], ended: [] });
      }),
  );

  it.effect("names a batch's model only when its children report the same one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const transcript = (model: string) =>
        `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", model, content: "Done." })}\n`;
      const sibling = "b468c0f3831a2560ee2fd50a8b927226";
      const siblingLogs = (profile: string) =>
        path.join(profile, "antigravity-acp", "brain", sibling, ".system_generated", "logs");
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-batch-model-" });
      yield* makeProfile({
        profile,
        transcript: transcript("gemini-4-neon-low"),
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: [LAUNCH, LAUNCH],
              children: [
                { id: CHILD, logUri },
                {
                  id: sibling,
                  logUri: NodeURL.pathToFileURL(path.join(siblingLogs(profile), "transcript.jsonl"))
                    .href,
                },
              ],
            }),
          ],
        ],
      });
      const writeSibling = (model: string) =>
        fs
          .makeDirectory(siblingLogs(profile), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(
                path.join(siblingLogs(profile), "transcript.jsonl"),
                transcript(model),
              ),
            ),
          );
      const readModel = readAntigravitySubagentTranscript({
        profileDirectory: profile,
        rootSessionId: ROOT,
        nativeTaskId: `${ROOT}:1`,
        launch: { title: null, prompt: "Readme check" },
        siblings: [],
      }).pipe(Effect.map(({ model }) => model));

      yield* writeSibling("gemini-4-neon-low");
      expect(yield* readModel).toBe("gemini-4-neon-low");
      yield* writeSibling("gemini-4-neon-high");
      expect(yield* readModel).toBeUndefined();
    }),
  );

  it.effect("shares one transcript budget across the batch", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(1_000),
      });
      const transcript = `${Array.from({ length: 300 }, () => filler).join("\n")}\n`;
      const { profile } = yield* makeProfile({
        transcript,
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 16 }, () => LAUNCH),
              children: Array.from({ length: 16 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      const children = yield* read(profile, `${ROOT}:1`);
      expect(children).toHaveLength(16);
      expect(children.every((child) => child.truncated)).toBe(true);
      expect(JSON.stringify(children).length).toBeLessThan(600 * 1024);
    }),
  );

  it.effect(
    "keeps tracking detached children and unread wakes past 256 inbox messages and 64 killed records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-long-session-" });
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
          conversationId: CHILD,
          subagentDescriptor: { typeName: "research", role: LAUNCH.role },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
          sender: ROOT,
          timestamp: "2026-12-08T16:35:29.000Z",
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_alive",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: LAUNCH.role, Prompt: LAUNCH.prompt }),
              },
            },
          },
        });
        const transcriptFile = path.join(
          profile,
          "antigravity-acp",
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.makeDirectory(path.dirname(transcriptFile), { recursive: true });
        yield* fs.writeFileString(
          transcriptFile,
          `${JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Audit complete.",
          })}\n`,
        );

        // 65 historical killed subagent records exceed the legacy 64-record ceiling.
        yield* Effect.forEach(
          Array.from({ length: 65 }, (_, index) => index),
          (index) => {
            const killedId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            return writeJson([ROOT, ".system_generated", "subagents", `${killedId}.json`], {
              conversationId: killedId,
              subagentDescriptor: { typeName: "research", role: `Old ${index}` },
              state: "SUBAGENT_STATE_KILLED",
            });
          },
          { concurrency: 16 },
        );

        // 260 historical read root inbox messages exceed the legacy 256-message ceiling.
        const readReceipts: Record<string, boolean> = {};
        yield* Effect.forEach(
          Array.from({ length: 260 }, (_, index) => index),
          (index) => {
            const id = `msg-${index}`;
            readReceipts[id] = true;
            return writeJson([ROOT, ".system_generated", "messages", `${id}.json`], {
              id,
              sender: `${ROOT}/task-${index}`,
              priority: "MESSAGE_PRIORITY_LOW",
              timestamp: "2026-12-08T16:00:00.000Z",
            });
          },
          { concurrency: 16 },
        );
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual({ atWork: ["call_alive"], parked: [], ended: [] });
        expect(
          yield* readAntigravityDetachedChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
          }),
        ).toEqual([
          {
            nativeTaskId: "call_alive",
            childSessionId: CHILD,
            title: LAUNCH.role,
            prompt: LAUNCH.prompt,
            parked: false,
          },
        ]);
        const transcript = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_alive",
          launch: { title: LAUNCH.role, prompt: LAUNCH.prompt },
          siblings: [],
        });
        expect(transcript.entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);

        // An unread high-priority wake past 260 read messages still holds the turn open.
        yield* writeJson([ROOT, ".system_generated", "messages", "wake-high.json"], {
          id: "wake-high",
          sender: `${ROOT}/task-wake`,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:36:00.000Z",
        });
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(true);

        // Once the child reports and the wake is marked read, neither remains active.
        yield* writeJson([ROOT, ".system_generated", "messages", "child-report.json"], {
          id: "child-report",
          sender: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:39:44.000Z",
          content: "Final report",
        });
        readReceipts["wake-high"] = true;
        readReceipts["child-report"] = true;
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual({ atWork: [], parked: [], ended: [] });
        expect(
          yield* readAntigravityDetachedChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
          }),
        ).toEqual([]);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(false);
      }),
  );

  it.effect(
    "detects unread high-priority inbox wakes and trailing waking SYSTEM_MESSAGE steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-pending-reply-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            ...segments,
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const pending = () =>
          readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT });

        // Empty profile or invalid session id fails closed.
        expect(yield* pending()).toBe(false);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: "../escape" }),
        ).toBe(false);

        // Low-priority unread notices (e.g. cancelled task / server restart) do not wake the agent.
        yield* write(
          ["messages", "low-1.json"],
          JSON.stringify({ id: "low-1", priority: "MESSAGE_PRIORITY_LOW", sender: "system" }),
        );
        expect(yield* pending()).toBe(false);

        // An unread high-priority message indicates a queued wake.
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${ROOT}/task-1`,
          }),
        );
        expect(yield* pending()).toBe(true);

        // Once marked read in read.json and followed by a completed PLANNER_RESPONSE, nothing is pending.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // A trailing waking SYSTEM_MESSAGE (even past a >64 KiB prefix) means the reply is in flight.
        const filler = JSON.stringify({
          step_index: 0,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(8_000),
        });
        yield* write(
          ["logs", "transcript.jsonl"],
          `${Array.from({ length: 12 }, () => filler).join("\n")}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_HIGH task-2 finished",
          })}\n`,
        );
        expect(yield* pending()).toBe(true);

        // A low-priority-only trailing SYSTEM_MESSAGE does not hold the turn open.
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_LOW server restart notice",
          })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // Nor does agy's own reminder, which names no priority, or a step with no content.
        const trailingStep = (content?: string) =>
          write(
            ["logs", "transcript.jsonl"],
            `${JSON.stringify({ step_index: 3, type: "SYSTEM_MESSAGE", status: "DONE", content })}\n`,
          );
        yield* trailingStep(
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>",
        );
        expect(yield* pending()).toBe(false);
        yield* trailingStep();
        expect(yield* pending()).toBe(false);

        // Corrupt read.json fails closed rather than treating messages as unread.
        yield* write(["messages", "read.json"], "{not json");
        expect(yield* pending()).toBe(false);

        // Symlinked transcript fails closed.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-pending-outside-" });
        const external = path.join(outside, "transcript.jsonl");
        yield* fs.writeFileString(
          external,
          `${JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH" })}\n`,
        );
        const transcriptPath = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.remove(transcriptPath);
        yield* fs.symlink(external, transcriptPath);
        expect(yield* pending()).toBe(false);
      }),
  );

  // A backtracking parser takes tens of seconds here and trips the test timeout.
  it("parses an unterminated inter-agent message with a long whitespace run in linear time", () => {
    const line = JSON.stringify({
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] sender=root content=hi${" ".repeat(200_000)}x`,
    });
    const entries = transcriptToSubagentEntries(line, { prompt: "launch" });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind === "user_message" && entries[0].text.startsWith("hi")).toBe(true);
  });

  it("maps Antigravity child transcript steps into standard thinking, tool, user, assistant, and error entries", () => {
    const transcript = [
      // Step 0 launch envelope is skipped (already projected as the child thread prompt).
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:44Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:44Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Read README.md and fix the typo\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:45Z",
        thinking: "Inspect README.md first and check lines.",
        tool_calls: [
          { name: "read_file", args: { Path: '"/project/README.md"' } },
          {
            name: "edit_file",
            args: {
              Path: '"/project/README.md"',
              Target: '"teh"',
              Replacement: '"the"',
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: '"npm test"',
              Cwd: '"/project"',
              toolSummary: '"Run tests"',
            },
          },
          {
            name: "grep_search",
            args: { Query: '"marker"', SearchPath: '"/project/src"' },
          },
          {
            name: "search_web",
            args: { query: '"antigravity acp"' },
          },
          {
            name: "read_url_content",
            args: { Url: '"https://example.com/docs"' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:46Z",
        content:
          "Created At: 2026-11-26T02:33:46+01:00\nCompleted At: 2026-11-26T02:33:47+01:00\n1: teh readme",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:47Z",
        content: "Edited README.md",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        created_at: "2026-11-26T01:33:48Z",
        error: "Command exited with code 1",
        content:
          "Created At: 2026-11-26T02:33:48+01:00\nEncountered error in step execution: Command exited with code 1",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:49Z",
        content: "src/index.ts:10:marker",
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:50Z",
        content: "See https://example.com/acp",
      },
      // Step 7 intentionally omitted for read_url_content to verify live in_progress vs finalized interrupted.
      // Internal harness reminders are skipped; inter-agent [Message] updates become user_message.
      {
        step_index: 8,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 9,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:52Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:52Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Also check CHANGELOG.md\n</SYSTEM_MESSAGE>",
      },
      { step_index: 10, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:55Z",
        content: "Fixed the typo in README.md and checked CHANGELOG.md.",
      },
      {
        step_index: 12,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "ERROR",
        error: "Transient warning",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const live = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: false,
    });
    expect(live.map((entry) => entry.kind)).toEqual([
      "reasoning",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "user_message",
      "assistant_message",
      "error",
    ]);

    const reasoning = live[0];
    expect(reasoning?.kind === "reasoning" && reasoning.text).toBe(
      "Inspect README.md first and check lines.",
    );
    const readTool = live[1];
    expect(readTool?.kind === "tool" && readTool.toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        rawOutput: "1: teh readme",
      },
    });
    const editTool = live[2];
    expect(editTool?.kind === "tool" && editTool.toolCall).toMatchObject({
      kind: "edit",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        content: [{ type: "diff", path: "/project/README.md", oldText: "teh", newText: "the" }],
      },
    });
    const execTool = live[3];
    expect(execTool?.kind === "tool" && execTool.toolCall).toMatchObject({
      kind: "execute",
      status: "failed",
      command: "npm test",
      title: "Run tests",
      data: { rawOutput: "Command exited with code 1" },
    });
    const grepTool = live[4];
    expect(grepTool?.kind === "tool" && grepTool.toolCall).toMatchObject({
      kind: "search",
      status: "completed",
      data: {
        rawInput: { query: "marker", pattern: "marker", path: "/project/src" },
        locations: [{ path: "/project/src" }],
      },
    });
    const webSearchTool = live[5];
    expect(webSearchTool?.kind === "tool" && webSearchTool.toolCall).toMatchObject({
      kind: "search",
      title: "Web search",
      status: "completed",
    });
    const pendingFetchLive = live[6];
    expect(pendingFetchLive?.kind === "tool" && pendingFetchLive.toolCall.status).toBe(
      "inProgress",
    );
    const followUpUser = live[7];
    expect(followUpUser?.kind === "user_message" && followUpUser.text).toBe(
      "Also check CHANGELOG.md",
    );
    const assistant = live[8];
    expect(assistant?.kind === "assistant_message" && assistant.text).toBe(
      "Fixed the typo in README.md and checked CHANGELOG.md.",
    );

    const finalized = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: true,
    });
    const pendingFetchFinal = finalized[6];
    expect(pendingFetchFinal?.kind === "tool" && pendingFetchFinal.projectedStatus).toBe(
      "interrupted",
    );

    const checkpointMidToolTranscript = [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/project/a.ts") } }],
      },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "export const a = 1;",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const checkpointEntries = transcriptToSubagentEntries(checkpointMidToolTranscript, {
      prompt: "Read a.ts",
    });
    expect(checkpointEntries).toHaveLength(1);
    expect(checkpointEntries[0]?.kind === "tool" && checkpointEntries[0].toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: { rawOutput: "export const a = 1;" },
    });
  });

  it("emits structured onicode/run_code identity and preserves failure headers in child transcripts", () => {
    const longOutput = `[exit 1 · 0.35 s · exec-child-long]\n${"log line\n".repeat(1_200)}Error: tail`;
    const transcript = [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "mcp_onicode_onicode_run_code",
            args: { code: JSON.stringify("throw new Error('boom');") },
          },
          {
            name: "mcp_onicode_run_code",
            args: { code: JSON.stringify("await new Promise(() => {});") },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("onicode_onicode"),
              ToolName: JSON.stringify("run_code"),
              Arguments: JSON.stringify({ code: "return 1;" }),
            },
          },
          {
            name: "mcp_onicode_onicode_run_code",
            args: { code: JSON.stringify("console.log('big'); throw new Error('tail');") },
          },
          {
            name: "mcp_github_get_issue",
            args: { number: "1" },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content:
          "Created At: 2026-12-12T00:00:00Z\nCompleted At: 2026-12-12T00:00:01Z\n[exit 1 · 0.20 s · exec-child-1]\nError: boom",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "[stopped · 0.10 s · exec-child-2]\nOniError unavailable (stopped): Stopped.",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "[running · exec-child-3 · detached]\nThe script runs on in the background.",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: longOutput,
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "issue #1",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const entries = transcriptToSubagentEntries(transcript, { prompt: "Check scripts" });
    expect(entries).toHaveLength(5);
    const tools = entries.map((entry) => {
      if (entry.kind !== "tool") throw new Error("expected tool entry");
      return entry.toolCall;
    });

    expect(extractMcpToolCallIdentity(tools[0]!)).toEqual({ server: "onicode", tool: "run_code" });
    expect(extractMcpToolCallIdentity(tools[0]!, { strict: true })).toEqual({
      server: "onicode",
      tool: "run_code",
    });
    expect(runCodeItemStatus(tools[0]!.data.rawOutput)).toBe("failed");

    expect(extractMcpToolCallIdentity(tools[1]!)).toEqual({ server: "onicode", tool: "run_code" });
    expect(runCodeItemStatus(tools[1]!.data.rawOutput)).toBe("interrupted");

    expect(extractMcpToolCallIdentity(tools[2]!, { strict: true })).toEqual({
      server: "onicode_onicode",
      tool: "run_code",
      input: { code: "return 1;" },
    });
    expect(runCodeItemStatus(tools[2]!.data.rawOutput)).toBe("completed");

    // Long failed output keeps its run_code header when bounded so status still resolves to failed.
    expect(extractMcpToolCallIdentity(tools[3]!)).toEqual({ server: "onicode", tool: "run_code" });
    expect(runCodeItemStatus(tools[3]!.data.rawOutput)).toBe("failed");

    // Foreign MCP tools are not misclassified as Onicode tools.
    expect(extractMcpToolCallIdentity(tools[4]!)).toBeUndefined();
  });

  it("does not project a swarm worker's opening board wake and assignment as follow-up user messages", () => {
    const brief = "Assigned slice: files 1-10. Fix the lint errors.";
    const transcript = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-15T03:14:10Z",
        content:
          "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T03:14:10Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-15T03:14:10Z",
        content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T03:14:10Z sender=${ROOT} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @worker-1):\n\n${brief}\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-15T03:14:11Z",
        content: "Done.",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const entries = transcriptToSubagentEntries(transcript, { prompt: brief, finalize: true });
    expect(entries.filter((entry) => entry.kind === "user_message")).toEqual([]);
  });

  it("skips a swarm worker's assignment that orders the task before the brief", () => {
    const brief = "Do not read or modify any files.";
    const task = "Reply ONE.";
    const envelope = (sender: string, body: string) =>
      `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T04:02:35Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}\n</SYSTEM_MESSAGE>`;
    const transcript = [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: envelope("system", "[swarm] new board message #1"),
      },
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        content: envelope(
          ROOT,
          `You have just started. Your assignment (recorded on the board as #1 for @worker-1):\n\nAssigned slice: ${task}\n\n${brief}`,
        ),
      },
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "ONE" },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const [launch] =
      antigravitySubagentLaunches({ action: "add", brief, tasks: [task, "Reply TWO."] }) ?? [];
    const entries = transcriptToSubagentEntries(transcript, {
      prompt: launch?.prompt ?? "",
      finalize: true,
    });
    expect(entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);
  });

  it.effect(
    "reads detached agy 1.5 and direct childSessionId transcripts via readAntigravitySubagentTranscript",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-transcript-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };

        yield* write(
          [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
          JSON.stringify({ conversationId: CHILD, subagentDescriptor: { role: "Researcher" } }),
        );
        yield* write(
          [CHILD, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Check package.json",
            sourceMetadata: {
              tool: {
                toolCall: {
                  id: "call_sub_1",
                  name: "invoke_subagent",
                  argumentsJson: JSON.stringify({
                    Role: "Researcher",
                    Prompt: "Check package.json",
                  }),
                },
              },
            },
          }),
        );
        yield* write(
          [CHILD, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "Check package.json",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Reading package.json now.",
              tool_calls: [{ name: "read_file", args: { Path: '"/project/package.json"' } }],
            },
            { step_index: 2, type: "GENERIC", status: "DONE", content: '{"name":"demo"}' },
            {
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Package name is demo.",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const { entries: detached } = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_sub_1",
          launch: { title: "Researcher", prompt: "Check package.json" },
          siblings: [],
          finalize: false,
        });
        expect(detached.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);
        // A lone child's ids and key already name it, so a sibling appearing later renames nothing.
        expect(detached.every((entry) => entry.childKey === CHILD)).toBe(true);
        expect(detached.every((entry) => entry.itemId.startsWith(`${CHILD}:`))).toBe(true);

        // Direct childSessionId fallback works even when no subagents/ inbox record exists (e.g. swarm worker).
        const { entries: direct } = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_swarm_unknown",
          childSessionId: CHILD,
          launch: { title: "@worker", prompt: "Check package.json" },
          siblings: [],
          finalize: true,
        });
        expect(direct.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);

        // A failed result is an error only when the transcript's head was not cut off before it.
        const tail = [
          { step_index: 2, type: "GENERIC", status: "ERROR", error: "Command exited with code 1" },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Tests fail." },
        ];
        const cutOffPlanner = {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          thinking: "x".repeat(300_000),
          tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
        };
        for (const [steps, kinds] of [
          [tail, ["error", "assistant_message"]],
          [[cutOffPlanner, ...tail], ["assistant_message"]],
        ] as const) {
          yield* write(
            [CHILD, ".system_generated", "logs", "transcript.jsonl"],
            steps.map((line) => JSON.stringify(line)).join("\n") + "\n",
          );
          const { entries } = yield* readAntigravitySubagentTranscript({
            profileDirectory: profile,
            rootSessionId: ROOT,
            nativeTaskId: "call_sub_1",
            launch: { title: "Researcher", prompt: "Check package.json" },
            siblings: [],
          });
          expect(entries.map((entry) => entry.kind)).toEqual(kinds);
        }
      }),
  );

  it.effect(
    "counts a detached child a stop notice ended as no longer at work, whatever its last step",
    () =>
      Effect.gen(function* () {
        for (const stopped of STOPPED_CASES) {
          const profile = yield* detachedChildProfile({
            lastStep: stopped.lastStep,
            childMessages: stopped.childMessages ?? [],
            unread: stopped.unread ?? [],
            parentMessages: [stopNotice(stopped.reason)],
          });
          expect(yield* childAtWork(profile), stopped.name).toEqual(STOPPED);
        }
      }),
  );

  it.effect("does not wait on a canceled swarm worker still marked working after restart", () =>
    Effect.gen(function* () {
      const canceled = {
        swarm: true,
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "CANCELED",
          created_at: BEFORE_STOP,
        },
      };
      const unconfirmed = yield* detachedChildProfile(canceled);
      expect(yield* childAtWork(unconfirmed)).toEqual(AT_WORK);

      const stopped = { ...canceled, parentMessages: [stopNotice("server restart")] };
      const stale = yield* detachedChildProfile(stopped);
      expect(yield* childAtWork(stale)).toEqual(STOPPED);

      const woken = yield* detachedChildProfile({
        ...stopped,
        childMessages: [{ ...taskWake, timestamp: "2026-12-06T23:15:02Z" }],
      });
      expect(yield* childAtWork(woken)).toEqual(AT_WORK);
    }),
  );

  it.effect("keeps a detached child the parent revived after the stop notice at work", () =>
    Effect.gen(function* () {
      const revived = yield* detachedChildProfile({
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: BEFORE_STOP,
        },
        childMessages: [
          {
            id: "revive",
            sender: ROOT,
            recipient: CHILD,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-06T23:15:02.004Z",
            content: "Pick the task up again.",
          },
        ],
        parentMessages: [stopNotice("user force cancellation")],
      });
      expect(yield* childAtWork(revived)).toEqual(AT_WORK);
    }),
  );

  it.effect(
    "treats agy subagent error, silent-idle, and explicit-cancel notices as stopped until a newer wake arrives",
    () =>
      Effect.gen(function* () {
        const errorNotice = (
          childId: string,
          timestamp: string,
          overrides?: Readonly<Record<string, unknown>>,
        ) => ({
          id: "1caba80d-8fc3-4114-948f-3f551b1de193",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp,
          renderDetails: { messageTitle: "Error from Neon PR #1130 Reviewer (self)" },
          content: `The subagent Neon PR #1130 Reviewer (self) with id "${childId}" encountered an error and has either stopped or failed to start execution: NOT_FOUND (code 404): Requested entity was not found.`,
          sourceMetadata: {
            conversationId: childId,
            stepIndex: 79,
            rootConversationId: ROOT,
            contentKind: "CONTENT_KIND_CONVERSATION",
          },
          ...overrides,
        });

        const baseLastStep = {
          step_index: 78,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-12T15:00:02Z",
          content: "Command exited with code 0.",
        };

        // Exact production agy 1.5.29 error notice drops the child from both readers and surfaces the failure.
        const errored = yield* detachedChildProfile({
          lastStep: baseLastStep,
          parentMessages: [errorNotice(CHILD, "2026-12-12T15:00:04.325817Z")],
        });
        expect(yield* childAtWork(errored)).toEqual(STOPPED);
        const erroredState = yield* readAntigravityChildrenWorkState({
          profileDirectory: errored,
          rootSessionId: ROOT,
          toolCallIds: ["call_child"],
        });
        expect(erroredState.atWork).toEqual([]);
        expect(erroredState.failed.get("call_child")?.failures).toMatchObject([
          {
            message: "NOT_FOUND (code 404): Requested entity was not found.",
            childKey: CHILD,
            itemId: `${CHILD}:error:1caba80d-8fc3-4114-948f-3f551b1de193`,
          },
        ]);
        expect(erroredState.failed.get("call_child")?.failures[0]?.occurredAt).toBeDefined();

        // Sub-millisecond ordering: a wake 100us before the error stays stopped; 100us after revives.
        const sameMsBefore = yield* detachedChildProfile({
          lastStep: baseLastStep,
          childMessages: [
            {
              id: "before-subms",
              sender: ROOT,
              recipient: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:00:04.325100Z",
              content: "Before error in same ms",
            },
          ],
          parentMessages: [errorNotice(CHILD, "2026-12-12T15:00:04.325817Z")],
        });
        expect(yield* childAtWork(sameMsBefore)).toEqual(STOPPED);

        const sameMsAfter = yield* detachedChildProfile({
          lastStep: baseLastStep,
          childMessages: [
            {
              id: "after-subms",
              sender: ROOT,
              recipient: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:00:04.325900Z",
              content: "After error in same ms",
            },
          ],
          parentMessages: [errorNotice(CHILD, "2026-12-12T15:00:04.325817Z")],
        });
        expect(yield* childAtWork(sameMsAfter)).toEqual(AT_WORK);

        // Multi-line prose starting with "The subagent " must not spoof an error notice.
        const multilineSpoof = yield* detachedChildProfile({
          lastStep: baseLastStep,
          parentMessages: [
            errorNotice(CHILD, "2026-12-12T15:00:04.325817Z", {
              content: `The subagent summary:\nwith id "${CHILD}" encountered an error and has either stopped or failed to start execution: fake`,
            }),
          ],
        });
        expect(yield* childAtWork(multilineSpoof)).toEqual(AT_WORK);

        // A later clean report after revival clears the prior error state.
        const recoveredAfterError = yield* detachedChildProfile({
          lastStep: baseLastStep,
          childMessages: [
            {
              id: "revive-for-recovery",
              sender: ROOT,
              recipient: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:01:00.000000Z",
              content: "Retry now.",
            },
          ],
          parentMessages: [
            errorNotice(CHILD, "2026-12-12T15:00:04.325817Z"),
            {
              id: "clean-report-after-retry",
              recipient: ROOT,
              sender: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:02:00.000000Z",
              content: "Retry succeeded.",
            },
          ],
        });
        const recoveredState = yield* readAntigravityChildrenWorkState({
          profileDirectory: recoveredAfterError,
          rootSessionId: ROOT,
          toolCallIds: ["call_child"],
        });
        expect(recoveredState.atWork).toEqual([]);
        expect(recoveredState.failed.size).toBe(0);
        expect(recoveredState.settledClean?.has("call_child")).toBe(true);

        // An unread follow-up sent before a failed-to-start error does not keep the errored child stuck.
        const failedToStartFollowUp = yield* detachedChildProfile({
          lastStep: baseLastStep,
          childMessages: [
            {
              id: "followup-before-error",
              sender: ROOT,
              recipient: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:00:03.000000Z",
              content: "Run round 2.",
            },
          ],
          unread: ["followup-before-error"],
          parentMessages: [errorNotice(CHILD, "2026-12-12T15:00:04.325817Z")],
        });
        expect(yield* childAtWork(failedToStartFollowUp)).toEqual(STOPPED);

        // Reviving the errored child with a later send_message puts it back at work.
        const revivedAfterError = yield* detachedChildProfile({
          lastStep: baseLastStep,
          childMessages: [
            {
              id: "revive-after-error",
              sender: ROOT,
              recipient: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:01:00.000000Z",
              content: "Retry now that the transient 404 cleared.",
            },
          ],
          parentMessages: [errorNotice(CHILD, "2026-12-12T15:00:04.325817Z")],
        });
        expect(yield* childAtWork(revivedAfterError)).toEqual(AT_WORK);

        // agy 1.5.29 silent-idle notice ("went idle without reporting anything back") also stops the child.
        const silentIdle = yield* detachedChildProfile({
          lastStep: baseLastStep,
          parentMessages: [
            {
              id: "silent-idle",
              recipient: ROOT,
              sender: "system",
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:00:04.325817Z",
              content: `Subagent ${CHILD} went idle without reporting anything back. Check its work, or send it a message at that id asking it to report back.`,
              sourceMetadata: {
                conversationId: CHILD,
                rootConversationId: ROOT,
                contentKind: "CONTENT_KIND_CONVERSATION",
              },
            },
          ],
        });
        expect(yield* childAtWork(silentIdle)).toEqual(STOPPED);

        // agy explicit user cancellation notice stops the child whether or not conversationId is attached.
        for (const sourceMetadata of [
          { conversationId: CHILD, rootConversationId: ROOT },
          undefined,
        ]) {
          const canceled = yield* detachedChildProfile({
            lastStep: baseLastStep,
            parentMessages: [
              {
                id: "explicit-cancel",
                recipient: ROOT,
                sender: "system",
                priority: "MESSAGE_PRIORITY_HIGH",
                timestamp: "2026-12-12T15:00:04.325817Z",
                content: `Subagent "${CHILD}" has been explicitly canceled by the user and will be idle until you send a message to it directly.`,
                ...(sourceMetadata === undefined ? {} : { sourceMetadata }),
              },
            ],
          });
          expect(yield* childAtWork(canceled)).toEqual(STOPPED);
        }

        // Spoofing / mismatched metadata must NOT falsely clear a live child.
        const otherChild = "99999999-9999-4000-8000-999999999999";
        for (const [label, parentMessage] of [
          [
            "missing conversationId on error notice",
            errorNotice(CHILD, "2026-12-12T15:00:04.325817Z", { sourceMetadata: {} }),
          ],
          [
            "mismatched conversationId on error notice",
            errorNotice(CHILD, "2026-12-12T15:00:04.325817Z", {
              sourceMetadata: { conversationId: otherChild },
            }),
          ],
          [
            "another child's idle notice quoting CHILD's error text",
            {
              id: "quoted-prose",
              recipient: ROOT,
              sender: "system",
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-12T15:00:04.325817Z",
              content: `Subagent ${otherChild} has gone idle. This was the subagent's most recent response: The subagent Reviewer (self) with id "${CHILD}" encountered an error and has either stopped or failed to start execution: fake`,
              sourceMetadata: { conversationId: otherChild },
            },
          ],
          [
            "background-tasks-only stop notice where agy auto-resumes subagents",
            {
              id: "bg-only-stop",
              recipient: ROOT,
              sender: "system",
              priority: "MESSAGE_PRIORITY_LOW",
              timestamp: STOPPED_AT,
              content:
                "[Notice] All your background tasks have been stopped due to server restart. Interrupted subagents are being resumed automatically and may report back on their own. Please resume your work and restart tasks as needed.",
            },
          ],
        ] as const) {
          const live = yield* detachedChildProfile({
            lastStep: {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: BEFORE_STOP,
            },
            parentMessages: [parentMessage],
          });
          expect(yield* childAtWork(live), label).toEqual(AT_WORK);
        }

        // Any global subagents-stopped notice reason (not only restart/force-cancel) stops the child.
        const stoppedByTimeout = yield* detachedChildProfile({
          lastStep: {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: BEFORE_STOP,
          },
          parentMessages: [stopNotice("timeout")],
        });
        expect(yield* childAtWork(stoppedByTimeout)).toEqual(STOPPED);

        // An undated reply from a classic child must never shadow a competing dated error notice.
        const undatedPlusError = yield* detachedChildProfile({
          lastStep: {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-12T15:00:00Z",
          },
          parentMessages: [
            { id: "undated-reply", recipient: ROOT, sender: CHILD, content: "Earlier summary." },
            errorNotice(CHILD, "2026-12-12T15:00:04.325817Z"),
          ],
        });
        const undatedPlusErrorState = yield* readAntigravityChildrenWorkState({
          profileDirectory: undatedPlusError,
          rootSessionId: ROOT,
          toolCallIds: ["call_child"],
        });
        expect(undatedPlusErrorState.atWork).toEqual([]);
        expect(undatedPlusErrorState.settledClean).toBeUndefined();
        expect(undatedPlusErrorState.failed.get("call_child")?.failures[0]?.message).toBe(
          "NOT_FOUND (code 404): Requested entity was not found.",
        );

        // A sibling that went idle without reporting back is excluded from cleanSiblingChildKeys.
        const silentSibling = "aaaaaaaa-aaaa-4000-8000-aaaaaaaaaaaa";
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const writeSilentBatch = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(undatedPlusError, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };
        yield* writeSilentBatch([ROOT, ".system_generated", "subagents", `${silentSibling}.json`], {
          conversationId: silentSibling,
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeSilentBatch([silentSibling, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T14:57:11.000000Z",
          content: "Sibling launch",
          sourceMetadata: {
            tool: { conversationId: ROOT, toolCall: { id: "call_child", name: "invoke_subagent" } },
          },
        });
        yield* writeSilentBatch([ROOT, ".system_generated", "messages", "silent-sib.json"], {
          id: "silent-sib",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:00:05.000000Z",
          content: `Subagent ${silentSibling} went idle without reporting anything back. Check its work, or send it a message at that id asking it to report back.`,
          sourceMetadata: { conversationId: silentSibling },
        });
        const silentSiblingState = yield* readAntigravityChildrenWorkState({
          profileDirectory: undatedPlusError,
          rootSessionId: ROOT,
          toolCallIds: ["call_child"],
        });
        expect(silentSiblingState.failed.get("call_child")?.cleanSiblingChildKeys).toEqual([]);
      }),
  );

  it.effect(
    "handles failed, parked-errored, canceled, stopped, and mixed-batch swarm workers while keeping live background commands holding the watchdog",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-swarm-failed-" });
        const failedPhaseWorker = "11111111-1111-4000-8000-111111111111";
        const erroredNoticeWorker = "22222222-2222-4000-8000-222222222222";
        const parkedFailedWorker = "33333333-3333-4000-8000-333333333333";
        const parkedErroredWorker = "44444444-4444-4000-8000-444444444444";
        const canceledWorker = "55555555-5555-4000-8000-555555555555";
        const batchSibling = "66666666-6666-4000-8000-666666666666";
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };
        const writeTranscript = (convId: string, steps: ReadonlyArray<Record<string, unknown>>) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            convId,
            ".system_generated",
            "logs",
            "transcript.jsonl",
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(
              Effect.andThen(
                fs.writeFileString(
                  file,
                  `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
                ),
              ),
            );
        };
        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Swarm failures",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            "failed-phase": {
              conversation_id: failedPhaseWorker,
              role: "worker",
              phase: "FAILED",
              wake_mode: "working",
            },
            "errored-notice": {
              conversation_id: erroredNoticeWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
            "parked-failed": {
              conversation_id: parkedFailedWorker,
              role: "worker",
              phase: "FAILED",
              wake_mode: "mentions",
            },
            "parked-errored": {
              conversation_id: parkedErroredWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "mentions",
            },
            "canceled-worker": {
              conversation_id: canceledWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        });
        for (const [convId, callId] of [
          [erroredNoticeWorker, "call_swarm_errored"],
          [parkedErroredWorker, "call_swarm_parked_errored"],
          [canceledWorker, "call_swarm_canceled"],
        ] as const) {
          yield* writeJson([convId, ".system_generated", "messages", "launch.json"], {
            id: "launch",
            sender: ROOT,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-12T14:57:11.000000Z",
            content: "Audit module",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: callId, name: "swarm" },
              },
            },
          });
        }
        // An undated board notification from the worker must NOT shadow its dated system error notice.
        yield* writeJson([ROOT, ".system_generated", "messages", "board-post.json"], {
          id: "board-post",
          recipient: ROOT,
          sender: erroredNoticeWorker,
          content: "[swarm] new board message #1",
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "worker-err.json"], {
          id: "worker-err",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:00:04.325817Z",
          content: `The subagent Swarm Worker (errored-notice) (self) with id "${erroredNoticeWorker}" encountered an error and has either stopped or failed to start execution: NOT_FOUND (code 404): Requested entity was not found.`,
          sourceMetadata: {
            conversationId: erroredNoticeWorker,
            stepIndex: 12,
            rootConversationId: ROOT,
            contentKind: "CONTENT_KIND_CONVERSATION",
          },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "parked-err.json"], {
          id: "parked-err",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:00:05.000000Z",
          content: `The subagent Swarm Worker (parked-errored) (self) with id "${parkedErroredWorker}" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429)`,
          sourceMetadata: {
            conversationId: parkedErroredWorker,
            stepIndex: 4,
            rootConversationId: ROOT,
            contentKind: "CONTENT_KIND_CONVERSATION",
          },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "canceled-worker.json"], {
          id: "canceled-worker",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:00:06.000000Z",
          content: `Subagent "${canceledWorker}" has been explicitly canceled by the user and will be idle until you send a message to it directly.`,
          sourceMetadata: { conversationId: canceledWorker },
        });

        const swarmFailedState = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [
            "call_swarm_failed_phase",
            "call_swarm_errored",
            "call_swarm_parked_failed",
            "call_swarm_parked_errored",
            "call_swarm_canceled",
          ],
          childSessionIds: new Map([
            ["call_swarm_failed_phase", [failedPhaseWorker]],
            ["call_swarm_errored", [erroredNoticeWorker]],
            ["call_swarm_parked_failed", [parkedFailedWorker]],
            ["call_swarm_parked_errored", [parkedErroredWorker]],
            ["call_swarm_canceled", [canceledWorker]],
          ]),
        });
        expect(swarmFailedState.atWork).toEqual([]);
        expect(swarmFailedState.failed.get("call_swarm_failed_phase")?.failures).toEqual([
          { message: "Swarm worker failed.", childKey: failedPhaseWorker },
        ]);
        expect(swarmFailedState.failed.get("call_swarm_errored")?.failures[0]?.message).toBe(
          "NOT_FOUND (code 404): Requested entity was not found.",
        );
        expect(swarmFailedState.failed.get("call_swarm_parked_failed")?.failures).toEqual([
          { message: "Swarm worker failed.", childKey: parkedFailedWorker },
        ]);
        expect(swarmFailedState.failed.get("call_swarm_parked_errored")?.failures[0]?.message).toBe(
          "RESOURCE_EXHAUSTED (code 429)",
        );
        expect(swarmFailedState.failed.has("call_swarm_canceled")).toBe(false);

        // Before revival: none of these halted/failed workers hold prompt background activity
        // when they have no active background command.
        const agentStartedAt = Date.parse("2026-12-12T14:00:00Z");
        expect(
          yield* readAntigravityPromptBackgroundActivity({
            profileDirectory: profile,
            rootSessionId: ROOT,
            agentStartedAt,
          }),
        ).toBeUndefined();

        // An errored worker that still has a live background command continues holding the watchdog
        // deadline without emitting a working progress token.
        const bgTaskId = `${erroredNoticeWorker}/task-188`;
        yield* writeTranscript(erroredNoticeWorker, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-12T14:58:00Z",
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"long-build"' } }],
          },
          {
            step_index: 2,
            type: "RUN_COMMAND",
            created_at: "2026-12-12T14:58:01Z",
            status: "RUNNING",
            content: `Created At: 2026-12-12T14:58:01Z\nTool is running as a background task with task id: ${bgTaskId}`,
          },
        ]);
        expect(
          yield* readAntigravityPromptBackgroundActivity({
            profileDirectory: profile,
            rootSessionId: ROOT,
            agentStartedAt,
          }),
        ).toEqual({
          holdsDeadline: true,
          progressTokens: [],
        });

        // Once that background task finishes (and the worker gets revived by a newer waking message),
        // it returns to atWork and resumes reporting working progress tokens.
        yield* writeTranscript(erroredNoticeWorker, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-12T14:58:00Z",
            status: "DONE",
            content: "Resumed.",
          },
        ]);
        yield* writeJson([erroredNoticeWorker, ".system_generated", "messages", "wake.json"], {
          id: "wake",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:02:00.000000Z",
          content: "[swarm] new board message #2",
        });
        const afterSwarmRevive = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_swarm_failed_phase", "call_swarm_errored"],
          childSessionIds: new Map([
            ["call_swarm_failed_phase", [failedPhaseWorker]],
            ["call_swarm_errored", [erroredNoticeWorker]],
          ]),
        });
        expect(afterSwarmRevive.atWork).toEqual(["call_swarm_errored"]);
        expect(afterSwarmRevive.failed.has("call_swarm_errored")).toBe(false);
        expect(afterSwarmRevive.failed.get("call_swarm_failed_phase")?.failures[0]?.message).toBe(
          "Swarm worker failed.",
        );
        const activityAfterRevive = yield* readAntigravityPromptBackgroundActivity({
          profileDirectory: profile,
          rootSessionId: ROOT,
          agentStartedAt,
        });
        expect(activityAfterRevive?.holdsDeadline).toBe(false);
        expect(activityAfterRevive?.progressTokens).toHaveLength(1);
        expect(activityAfterRevive?.progressTokens[0]?.startsWith(`${erroredNoticeWorker}:`)).toBe(
          true,
        );

        // Mixed multi-child batch: one errored child + one still-working sibling stays in atWork;
        // once the sibling parks cleanly, the batch reports the failure with only clean siblings in
        // cleanSiblingChildKeys (excluding canceled siblings).
        const canceledSibling = "99999999-9999-4000-8000-999999999999";
        yield* writeJson([ROOT, ".system_generated", "subagents", `${erroredNoticeWorker}.json`], {
          conversationId: erroredNoticeWorker,
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([ROOT, ".system_generated", "subagents", `${batchSibling}.json`], {
          conversationId: batchSibling,
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([ROOT, ".system_generated", "subagents", `${canceledSibling}.json`], {
          conversationId: canceledSibling,
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([erroredNoticeWorker, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T14:57:11.000000Z",
          content: "Batch task 1",
          sourceMetadata: {
            tool: { conversationId: ROOT, toolCall: { id: "call_mixed_batch", name: "swarm" } },
          },
        });
        yield* writeJson([batchSibling, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T14:57:11.000000Z",
          content: "Batch task 2",
          sourceMetadata: {
            tool: { conversationId: ROOT, toolCall: { id: "call_mixed_batch", name: "swarm" } },
          },
        });
        yield* writeJson([canceledSibling, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T14:57:11.000000Z",
          content: "Batch task 3",
          sourceMetadata: {
            tool: { conversationId: ROOT, toolCall: { id: "call_mixed_batch", name: "swarm" } },
          },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "worker-err-2.json"], {
          id: "worker-err-2",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:03:00.000000Z",
          content: `The subagent Swarm Worker (errored-notice) (self) with id "${erroredNoticeWorker}" encountered an error and has either stopped or failed to start execution: INTERNAL (code 500)`,
          sourceMetadata: { conversationId: erroredNoticeWorker },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "sibling-canceled.json"], {
          id: "sibling-canceled",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:03:01.000000Z",
          content: `Subagent "${canceledSibling}" has been explicitly canceled by the user and will be idle until you send a message to it directly.`,
          sourceMetadata: { conversationId: canceledSibling },
        });
        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Mixed batch",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            "errored-notice": {
              conversation_id: erroredNoticeWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
            sibling: {
              conversation_id: batchSibling,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
            canceled: {
              conversation_id: canceledSibling,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        });
        const whileSiblingRuns = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_mixed_batch"],
        });
        expect(whileSiblingRuns.atWork).toEqual(["call_mixed_batch"]);
        expect(whileSiblingRuns.failed.has("call_mixed_batch")).toBe(false);

        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Mixed batch",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            "errored-notice": {
              conversation_id: erroredNoticeWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
            sibling: {
              conversation_id: batchSibling,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "mentions",
            },
            canceled: {
              conversation_id: canceledSibling,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        });
        const afterSiblingParks = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_mixed_batch"],
        });
        expect(afterSiblingParks.atWork).toEqual([]);
        expect(afterSiblingParks.failed.get("call_mixed_batch")).toMatchObject({
          cleanSiblingChildKeys: [batchSibling],
          failures: [{ childKey: erroredNoticeWorker, message: "INTERNAL (code 500)" }],
        });

        // A batch with only an errored child and a canceled sibling reports no clean siblings.
        yield* writeJson([ROOT, ".system_generated", "subagents", `${batchSibling}.json`], {
          conversationId: batchSibling,
          state: "SUBAGENT_STATE_KILLED",
        });
        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Failed + Canceled batch",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            "errored-notice": {
              conversation_id: erroredNoticeWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
            canceled: {
              conversation_id: canceledSibling,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        });
        const failedPlusCanceled = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_mixed_batch"],
        });
        expect(failedPlusCanceled.atWork).toEqual([]);
        expect(failedPlusCanceled.failed.get("call_mixed_batch")).toMatchObject({
          cleanSiblingChildKeys: [],
          failures: [{ childKey: erroredNoticeWorker, message: "INTERNAL (code 500)" }],
        });

        // A global subagents-stopped notice also stops a stale working swarm worker.
        const stoppedSwarmWorker = "77777777-7777-4000-8000-777777777777";
        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Global stop",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            worker: {
              conversation_id: stoppedSwarmWorker,
              role: "worker",
              phase: "RUNNING",
              wake_mode: "working",
            },
          },
        });
        yield* writeJson([stoppedSwarmWorker, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-06T23:13:53.264Z",
          content: "Work before stop",
        });
        yield* writeJson([stoppedSwarmWorker, ".system_generated", "messages", "read.json"], {
          launch: true,
        });
        yield* writeTranscript(stoppedSwarmWorker, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: BEFORE_STOP,
          },
        ]);
        yield* writeJson(
          [ROOT, ".system_generated", "messages", "stop-notice.json"],
          stopNotice("server restart"),
        );
        const afterGlobalStop = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_stopped_swarm"],
          childSessionIds: new Map([["call_stopped_swarm", [stoppedSwarmWorker]]]),
        });
        expect(afterGlobalStop.atWork).toEqual([]);
        expect(afterGlobalStop.failed.size).toBe(0);
        expect(afterGlobalStop.settledClean?.has("call_stopped_swarm")).toBe(true);
        // Watchdog also drops a stale working swarm worker stopped by a global stop notice.
        expect(
          yield* readAntigravityPromptBackgroundActivity({
            profileDirectory: profile,
            rootSessionId: ROOT,
            agentStartedAt,
          }),
        ).toBeUndefined();

        // A worker marked desired_state: STOPPED + phase: FAILED without a subagents/ file still
        // surfaces as failed, and keeps its real error notice detail even after a later board wake.
        const stoppedAndFailedWorker = "88888888-8888-4000-8000-888888888888";
        yield* writeJson([ROOT, ".system_generated", "swarm", "members.json"], {
          title: "Stopped+Failed",
          members: {
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            worker: {
              conversation_id: stoppedAndFailedWorker,
              role: "worker",
              desired_state: "STOPPED",
              phase: "FAILED",
              wake_mode: "mentions",
            },
          },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "sf-err.json"], {
          id: "sf-err",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:00:04.000000Z",
          content: `The subagent Swarm Worker (worker) (self) with id "${stoppedAndFailedWorker}" encountered an error and has either stopped or failed to start execution: PERMISSION_DENIED (code 403)`,
          sourceMetadata: { conversationId: stoppedAndFailedWorker },
        });
        yield* writeJson([stoppedAndFailedWorker, ".system_generated", "messages", "board.json"], {
          id: "board",
          sender: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-12T15:05:00.000000Z",
          content: "[swarm] new board message #9",
        });
        const stoppedAndFailedState = yield* readAntigravityChildrenWorkState({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_stopped_failed"],
          childSessionIds: new Map([["call_stopped_failed", [stoppedAndFailedWorker]]]),
        });
        expect(stoppedAndFailedState.atWork).toEqual([]);
        expect(stoppedAndFailedState.failed.get("call_stopped_failed")?.failures).toMatchObject([
          {
            childKey: stoppedAndFailedWorker,
            itemId: `${stoppedAndFailedWorker}:error:sf-err`,
            message: "PERMISSION_DENIED (code 403)",
          },
        ]);
      }),
  );

  it.effect(
    "reports active swarm worker transcript progress and open tools, ignoring parked, killed, and coordinator members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-swarm-activity-" });
        const workerOne = "11111111-1111-4000-8000-111111111111";
        const workerTwo = "22222222-2222-4000-8000-222222222222";
        const brainFile = (segments: ReadonlyArray<string>) =>
          path.join(profile, "antigravity-acp", "brain", ...segments);
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = brainFile(segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const writeMembers = (members: Record<string, unknown>) =>
          writeFile(
            [ROOT, ".system_generated", "swarm", "members.json"],
            JSON.stringify({ title: "Swarm", members }),
          );
        const writeTranscript = (convId: string, steps: ReadonlyArray<Record<string, unknown>>) =>
          writeFile(
            [convId, ".system_generated", "logs", "transcript.jsonl"],
            `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
          );
        const agentStartedAt = Date.parse("2026-12-06T05:00:00Z");
        const plannedAt = "2026-12-06T05:10:00Z";
        const activity = (rootSessionId = ROOT) =>
          readAntigravityPromptBackgroundActivity({
            profileDirectory: profile,
            rootSessionId,
            agentStartedAt,
          });

        // Missing roster or invalid session id fails closed.
        expect(yield* activity()).toBeUndefined();
        expect(yield* activity("../escape")).toBeUndefined();

        // Coordinator, self conversation_id, parked, killed, and stopped members do not count as working.
        yield* writeMembers({
          coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "working" },
          selfImpostor: { conversation_id: ROOT, role: "worker", wake_mode: "working" },
          parkedMentions: {
            conversation_id: workerOne,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "mentions",
          },
          parkedAnything: {
            conversation_id: workerTwo,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "anything",
          },
          killedFlag: {
            conversation_id: "33333333-3333-4000-8000-333333333333",
            role: "worker",
            killed: true,
            wake_mode: "working",
          },
          killedPhase: {
            conversation_id: "44444444-4444-4000-8000-444444444444",
            role: "worker",
            desired_state: "KILLED",
            phase: "KILLED",
            wake_mode: "working",
          },
          stopped: {
            conversation_id: "55555555-5555-4000-8000-555555555555",
            role: "worker",
            desired_state: "STOPPED",
            phase: "STOPPED",
            wake_mode: "working",
          },
        });
        expect(yield* activity()).toBeUndefined();

        // A working worker without a transcript yet reports a deterministic baseline token.
        yield* writeMembers({
          coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
          worker: {
            conversation_id: workerOne,
            role: "worker",
            desired_state: "RUNNING",
            phase: "RUNNING",
            wake_mode: "working",
          },
        });
        const initial = yield* activity();
        expect(initial).toEqual({
          holdsDeadline: false,
          progressTokens: [`${workerOne}:0:-1`],
        });

        // A worker marked SUBAGENT_STATE_KILLED in subagents/ is excluded even if members.json lags.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${workerOne}.json`],
          JSON.stringify({ conversationId: workerOne, state: "SUBAGENT_STATE_KILLED" }),
        );
        expect(yield* activity()).toBeUndefined();

        // Mark worker alive again and verify transcript growth updates progressToken.
        yield* writeFile(
          [ROOT, ".system_generated", "subagents", `${workerOne}.json`],
          JSON.stringify({ conversationId: workerOne, state: "SUBAGENT_STATE_ALIVE" }),
        );
        yield* writeTranscript(workerOne, [
          { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Investigating" },
        ]);
        const afterStep0 = yield* activity();
        expect(afterStep0?.holdsDeadline).toBe(false);
        expect(afterStep0?.progressTokens).not.toEqual(initial?.progressTokens);

        // Single open tool call sets holdsDeadline: true.
        yield* writeTranscript(workerOne, [
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"vp test"' } }],
          },
        ]);
        const withOpenTool = yield* activity();
        expect(withOpenTool?.holdsDeadline).toBe(true);
        expect(withOpenTool?.progressTokens).not.toEqual(afterStep0?.progressTokens);

        // Parallel [read_file, run_command] with one GENERIC DONE still has run_command open.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/a.ts"' } },
              { name: "run_command", args: { CommandLine: '"vp test"' } },
            ],
          },
          { step_index: 3, type: "GENERIC", status: "DONE", content: "file contents" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // A RUNNING tool result step also holds the deadline.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "run_command", args: { CommandLine: '"vp test"' } }],
          },
          { step_index: 3, type: "GENERIC", status: "RUNNING", content: "running..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // Completed tool calls and swarm_wait do not hold the deadline indefinitely.
        yield* writeTranscript(workerOne, [
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "post_message", args: { text: '"@coordinator done"' } },
              { name: "swarm_wait", args: { since: 5 } },
            ],
          },
          { step_index: 3, type: "GENERIC", status: "DONE", content: "posted #6" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A running swarm_wait result pairs with the swarm_wait call and does not hold.
        yield* writeTranscript(workerOne, [
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name: "swarm_wait", args: { since: 6 } }],
          },
          { step_index: 5, type: "GENERIC", status: "RUNNING" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A running result whose planner is beyond the read tail is not known to be an open tool.
        yield* writeTranscript(workerOne, [
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            content: "x".repeat(300 * 1024),
            tool_calls: [{ name: "swarm_wait", args: { since: 6 } }],
          },
          { step_index: 5, type: "GENERIC", status: "RUNNING" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);

        // A finished swarm_wait does not stand in for the run_command still open beside it.
        yield* writeTranscript(workerOne, [
          {
            step_index: 6,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "swarm_wait", args: { since: 6 } },
              { name: "run_command", args: { CommandLine: '"vp test"' } },
            ],
          },
          { step_index: 7, type: "GENERIC", status: "DONE", content: "board quiet" },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // regression: #45844 a worker parked on a backgrounded render, as agy 1.5.20 records it.
        const taskId = `${workerOne}/task-9`;
        const render = (createdAt: string) => [
          {
            step_index: 8,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          },
          {
            step_index: 9,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: createdAt,
            content: `Created At: ${createdAt}\nTool is running as a background task with task id: ${taskId}\nTask Description: blender -b scene.blend`,
          },
          {
            step_index: 10,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            content: `Rendering as ${taskId}.`,
            tool_calls: [{ name: "swarm_wait", args: { since: 7 } }],
          },
        ];
        const parked = (wakeMode: string) =>
          writeMembers({
            coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
            worker: {
              conversation_id: workerOne,
              role: "worker",
              desired_state: "RUNNING",
              phase: "RUNNING",
              wake_mode: wakeMode,
            },
          });
        yield* parked("mentions");
        yield* writeTranscript(workerOne, render("2026-12-06T05:13:40Z"));
        expect(yield* activity()).toEqual({ holdsDeadline: true, progressTokens: [] });

        // A finish notice from the task itself, or a manage_task cancel result, ends the task.
        const notice = (sender: string, body: string) => ({
          step_index: 11,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n\n[Message] timestamp=2026-12-06T06:00:00Z sender=${sender} priority=MESSAGE_PRIORITY_HIGH content=${body}`,
        });
        const finished = `Task id "${taskId}" finished with result:\n\nThe command exited with code 0.`;
        const afterCall = (name: string, content: string) => [
          {
            step_index: 11,
            type: "PLANNER_RESPONSE",
            created_at: plannedAt,
            status: "DONE",
            tool_calls: [{ name, args: {} }],
          },
          { step_index: 12, type: "GENERIC", status: "DONE", content },
        ];
        const cancelled = `Created At: 2026-12-06T06:00:00Z\nCompleted At: 2026-12-06T06:00:00Z\nTask "${taskId}" cancelled.`;
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z"),
          notice(taskId, finished),
        ]);
        expect(yield* activity()).toBeUndefined();
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z"),
          ...afterCall("manage_task", cancelled),
        ]);
        expect(yield* activity()).toBeUndefined();

        // The same text quoted by another task's notice or by other tool output ends nothing.
        for (const quoted of [
          [
            notice(
              `${workerTwo}/task-1`,
              `Task id "${workerTwo}/task-1" finished with result:\n[Message] sender=${taskId} content=${finished}`,
            ),
          ],
          afterCall("view_file", `Task "${taskId}" cancelled.`),
          [
            {
              step_index: 11,
              type: "VIEW_FILE",
              status: "DONE",
              content: notice(taskId, finished).content,
            },
          ],
        ]) {
          yield* writeTranscript(workerOne, [...render("2026-12-06T05:13:40Z"), ...quoted]);
          expect((yield* activity())?.holdsDeadline).toBe(true);
        }

        // A parked worker's run_command still running holds, even without a background task id.
        yield* writeTranscript(workerOne, [
          ...render("2026-12-06T05:13:40Z").slice(0, 1),
          { step_index: 9, type: "GENERIC", status: "RUNNING", content: "rendering..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(true);

        // A task or call from before the current agent process died with that process.
        yield* writeTranscript(workerOne, render("2026-12-06T04:59:00Z"));
        expect(yield* activity()).toBeUndefined();
        yield* parked("working");
        yield* writeTranscript(workerOne, [
          { ...render("2026-12-06T04:59:00Z")[0], created_at: "2026-12-06T04:59:00Z" },
          { step_index: 9, type: "RUN_COMMAND", status: "RUNNING", content: "rendering..." },
        ]);
        expect((yield* activity())?.holdsDeadline).toBe(false);
      }),
  );

  it.effect(
    "streams inbox messages over 1 MB without dropping active subagents, error notices, or unread wakes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "onicode-antigravity-large-inbox-",
        });
        const brain = path.join(profileDirectory, "antigravity-acp", "brain");
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(brain, ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        // 1. Live subagent with a >1 MB `sender: "user"` `stepPayload` message in the parent inbox.
        yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
          conversationId: CHILD,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role: "Wave I1 Builder" },
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
          id: "launch",
          sender: ROOT,
          recipient: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T19:12:16.809771Z",
          content: "Build Wave I1",
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_wave_i1",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: "Wave I1 Builder", Prompt: "Build Wave I1" }),
              },
            },
          },
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "large-user.json"], {
          id: "large-user",
          recipient: ROOT,
          sender: "user",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T18:53:00.822561Z",
          stepPayload: "A".repeat(1_600_000),
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], {
          "large-user": true,
        });

        const workState = yield* readAntigravityChildrenWorkState({
          profileDirectory,
          rootSessionId: ROOT,
          toolCallIds: ["call_wave_i1"],
        });
        expect(workState.atWork).toEqual(["call_wave_i1"]);

        const detached = yield* readAntigravityDetachedChildrenAtWork({
          profileDirectory,
          rootSessionId: ROOT,
        });
        expect(detached.map((entry) => entry.nativeTaskId)).toEqual(["call_wave_i1"]);

        // 2. Unread high-priority message over 1 MB with `stepPayload` still marks a pending reply.
        yield* writeJson([ROOT, ".system_generated", "messages", "large-unread-wake.json"], {
          id: "large-unread-wake",
          recipient: ROOT,
          sender: "user",
          stepPayload: `escaped \\"quote\\" ${"B".repeat(1_400_000)}`,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T19:15:00.000000Z",
        });
        expect(
          yield* readAntigravityPendingReply({
            profileDirectory,
            sessionId: ROOT,
          }),
        ).toBe(true);

        // 3. Oversized error notice (>1 MB `content` before `sourceMetadata`) still settles & fails the child.
        yield* writeJson([ROOT, ".system_generated", "messages", "large-error.json"], {
          id: "large-error",
          recipient: ROOT,
          sender: "system",
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T19:20:00.000000Z",
          content: `The subagent Wave I1 Builder (self) with id "${CHILD}" encountered an error and has either stopped or failed to start execution: Error 500 \\"boom\\" ${"x".repeat(1_300_000)}`,
          sourceMetadata: {
            conversationId: CHILD,
            rootConversationId: ROOT,
          },
        });
        const failedState = yield* readAntigravityChildrenWorkState({
          profileDirectory,
          rootSessionId: ROOT,
          toolCallIds: ["call_wave_i1"],
        });
        expect(failedState.atWork).toEqual([]);
        expect(failedState.failed.get("call_wave_i1")?.failures[0]?.message).toContain(
          'Error 500 \\"boom\\"',
        );

        // 4. Launch message whose `sourceMetadata.tool.toolCall.argumentsJson` exceeds 1 MB still
        // preserves `toolCall.id` and `toolCall.name` so the child stays tracked.
        const hugePromptChild = "44444444-4444-4000-8000-444444444444";
        yield* writeJson([ROOT, ".system_generated", "subagents", `${hugePromptChild}.json`], {
          conversationId: hugePromptChild,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role: "Huge Prompt Worker" },
        });
        yield* writeJson([hugePromptChild, ".system_generated", "messages", "launch.json"], {
          id: "launch-huge",
          sender: ROOT,
          recipient: hugePromptChild,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T19:25:00.000000Z",
          content: "Fallback prompt",
          sourceMetadata: {
            conversationId: ROOT,
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_huge_prompt",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({
                  Role: "Huge Prompt Worker",
                  Prompt: "P".repeat(1_200_000),
                }),
              },
            },
          },
        });
        const hugePromptState = yield* readAntigravityChildrenWorkState({
          profileDirectory,
          rootSessionId: ROOT,
          toolCallIds: ["call_huge_prompt"],
        });
        expect(hugePromptState.atWork).toEqual(["call_huge_prompt"]);
        const hugeDetached = yield* readAntigravityDetachedChildrenAtWork({
          profileDirectory,
          rootSessionId: ROOT,
        });
        expect(hugeDetached.map((entry) => entry.nativeTaskId)).toContain("call_huge_prompt");
      }),
  );

  it.effect(
    "keeps a reported child at work while a descendant subagent it launched is still working",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped({
          prefix: "onicode-antigravity-descendant-",
        });
        const brain = path.join(profileDirectory, "antigravity-acp", "brain");
        const GRANDCHILD = "33333333-3333-4000-8000-333333333333";
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(brain, ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
          conversationId: CHILD,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role: "Coordinator Child" },
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
          id: "launch-child",
          sender: ROOT,
          recipient: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:00:00.000000Z",
          content: "Coordinate",
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_tree",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: "Coordinator Child", Prompt: "Coordinate" }),
              },
            },
          },
        });
        // Child sends an interim status update back to ROOT while its grandchild is still working.
        yield* writeJson([ROOT, ".system_generated", "messages", "interim.json"], {
          id: "interim",
          sender: CHILD,
          recipient: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:01:00.000000Z",
          content: "Waiting for grandchild worker.",
        });
        yield* writeJson([CHILD, ".system_generated", "subagents", `${GRANDCHILD}.json`], {
          conversationId: GRANDCHILD,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role: "Grandchild Worker" },
        });
        yield* writeJson([GRANDCHILD, ".system_generated", "messages", "launch.json"], {
          id: "launch-grandchild",
          sender: CHILD,
          recipient: GRANDCHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:00:30.000000Z",
          content: "Do leaf work",
          sourceMetadata: {
            tool: {
              conversationId: CHILD,
              toolCall: { id: "call_leaf", name: "invoke_subagent" },
            },
          },
        });

        expect(
          (yield* readAntigravityChildrenWorkState({
            profileDirectory,
            rootSessionId: ROOT,
            toolCallIds: ["call_tree"],
          })).atWork,
        ).toEqual(["call_tree"]);
        expect(
          (yield* readAntigravityDetachedChildrenAtWork({
            profileDirectory,
            rootSessionId: ROOT,
          })).map((entry) => entry.nativeTaskId),
        ).toEqual(["call_tree"]);

        // Once the grandchild reports back to CHILD (waking CHILD), CHILD stays at work until it
        // reports its final synthesis back to ROOT.
        yield* writeJson([CHILD, ".system_generated", "messages", "grandchild-done.json"], {
          id: "grandchild-done",
          sender: GRANDCHILD,
          recipient: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:02:00.000000Z",
          content: "Leaf work complete.",
        });
        expect(
          (yield* readAntigravityChildrenWorkState({
            profileDirectory,
            rootSessionId: ROOT,
            toolCallIds: ["call_tree"],
          })).atWork,
        ).toEqual(["call_tree"]);

        yield* writeJson([ROOT, ".system_generated", "messages", "child-final.json"], {
          id: "child-final",
          sender: CHILD,
          recipient: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:03:00.000000Z",
          content: "All leaf work integrated.",
        });
        expect(
          (yield* readAntigravityChildrenWorkState({
            profileDirectory,
            rootSessionId: ROOT,
            toolCallIds: ["call_tree"],
          })).atWork,
        ).toEqual([]);

        // A root-level stop notice propagates down to pre-stop grandchildren even when CHILD is
        // revived and reports back without reviving or killing GRANDCHILD.
        const STALE_GRANDCHILD = "55555555-5555-4000-8000-555555555555";
        yield* writeJson([CHILD, ".system_generated", "subagents", `${STALE_GRANDCHILD}.json`], {
          conversationId: STALE_GRANDCHILD,
          state: "SUBAGENT_STATE_ALIVE",
          subagentDescriptor: { role: "Pre-Stop Grandchild" },
        });
        yield* writeJson([STALE_GRANDCHILD, ".system_generated", "messages", "launch.json"], {
          id: "launch-stale-grandchild",
          sender: CHILD,
          recipient: STALE_GRANDCHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:03:10.000000Z",
          content: "Pre-stop work",
          sourceMetadata: {
            tool: {
              conversationId: CHILD,
              toolCall: { id: "call_stale_leaf", name: "invoke_subagent" },
            },
          },
        });
        yield* writeJson([STALE_GRANDCHILD, ".system_generated", "messages", "read.json"], {
          "launch-stale-grandchild": true,
        });
        const staleTranscript = path.join(
          brain,
          STALE_GRANDCHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.makeDirectory(path.dirname(staleTranscript), { recursive: true });
        yield* fs.writeFileString(
          staleTranscript,
          `${JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-13T10:03:20Z",
          })}\n`,
        );
        // Before root stop, STALE_GRANDCHILD keeps CHILD at work.
        expect(
          (yield* readAntigravityChildrenWorkState({
            profileDirectory,
            rootSessionId: ROOT,
            toolCallIds: ["call_tree"],
          })).atWork,
        ).toEqual(["call_tree"]);
        // Root stop notice stops all descendants; reviving CHILD alone does not revive STALE_GRANDCHILD.
        yield* writeJson([ROOT, ".system_generated", "messages", "root-stop.json"], {
          id: "root-stop",
          sender: "system",
          recipient: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:04:00.000000Z",
          content:
            "[Notice] All your subagents and background tasks have been stopped due to server restart.",
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "revive-child.json"], {
          id: "revive-child",
          sender: ROOT,
          recipient: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:04:30.000000Z",
          content: "Finish without grandchild.",
        });
        yield* writeJson([ROOT, ".system_generated", "messages", "child-after-stop.json"], {
          id: "child-after-stop",
          sender: CHILD,
          recipient: ROOT,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-13T10:05:00.000000Z",
          content: "Finished.",
        });
        expect(
          (yield* readAntigravityChildrenWorkState({
            profileDirectory,
            rootSessionId: ROOT,
            toolCallIds: ["call_tree"],
          })).atWork,
        ).toEqual([]);
      }),
  );

  it.effect("classifies between-steps transcript tails and CHECKPOINT compaction records", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "oni-agy-pending-reply-",
      });
      const transcriptFile = path.join(
        profileDirectory,
        "antigravity-acp",
        "brain",
        ROOT,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const writeSteps = (steps: ReadonlyArray<Record<string, unknown>>) =>
        fs
          .makeDirectory(path.dirname(transcriptFile), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(
                transcriptFile,
                `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
              ),
            ),
          );
      const checkBoth = () =>
        Effect.all([
          readAntigravityPendingReply({ profileDirectory, sessionId: ROOT, betweenSteps: false }),
          readAntigravityPendingReply({ profileDirectory, sessionId: ROOT, betweenSteps: true }),
          readAntigravityPendingCompaction({ profileDirectory, sessionId: ROOT }),
        ]);

      // CHECKPOINT after tool result, wake, normal prompt, and consecutive CHECKPOINTs.
      yield* writeSteps([
        { step_index: 374, type: "GENERIC", status: "DONE", content: "ok" },
        { step_index: 375, type: "CHECKPOINT", status: "DONE", content: "# Summary" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        true,
        { compactionId: "checkpoint:375", continuesReply: true },
      ]);

      yield* writeSteps([
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "priority=MESSAGE_PRIORITY_HIGH wake",
        },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Summary" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        true,
        { compactionId: "checkpoint:2", continuesReply: true },
      ]);

      yield* writeSteps([
        {
          step_index: 1,
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\nFix tests\n</USER_REQUEST>",
        },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Summary" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        true,
        { compactionId: "checkpoint:2", continuesReply: true },
      ]);

      yield* writeSteps([
        { step_index: 1, type: "GENERIC", status: "DONE", content: "ok" },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Summary 1" },
        { step_index: 3, type: "CHECKPOINT", status: "DONE", content: "# Summary 2" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        true,
        { compactionId: "checkpoint:3", continuesReply: true },
      ]);

      // CHECKPOINT after manual /compact, final PLANNER_RESPONSE, or terminal/canceled steps does
      // NOT expect another reply, though readAntigravityPendingCompaction still reports compactionId.
      yield* writeSteps([
        {
          step_index: 1,
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n/compact\n</USER_REQUEST>",
        },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Compacted" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        false,
        { compactionId: "checkpoint:2", continuesReply: false },
      ]);

      for (const nonWakingPredecessor of [
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "All done." },
        { step_index: 1, type: "ERROR_MESSAGE", status: "DONE", error: "503" },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "priority=MESSAGE_PRIORITY_LOW notice",
        },
        { step_index: 1, type: "GENERIC", status: "CANCELED", content: "stopped" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "CANCELED",
          tool_calls: [{ name: "run_command" }],
        },
      ]) {
        yield* writeSteps([
          nonWakingPredecessor,
          { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Post-terminal" },
        ]);
        expect(yield* checkBoth()).toEqual([
          false,
          false,
          { compactionId: "checkpoint:2", continuesReply: false },
        ]);
      }

      // Expands past the 64 KiB fast-path window when the predecessor step is large (>64 KiB).
      yield* writeSteps([
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "x".repeat(70 * 1024),
        },
        { step_index: 2, type: "CHECKPOINT", status: "DONE", content: "# Post-large-reply" },
      ]);
      expect(yield* checkBoth()).toEqual([
        false,
        false,
        { compactionId: "checkpoint:2", continuesReply: false },
      ]);

      // RUNNING CHECKPOINT still expects a reply (pendingReply=true), but is not yet a completed
      // compaction record so it cannot be recorded in completedCompactionIds early.
      yield* writeSteps([
        { step_index: 1, type: "GENERIC", status: "DONE", content: "ok" },
        { step_index: 2, type: "CHECKPOINT", status: "RUNNING" },
      ]);
      expect(yield* checkBoth()).toEqual([false, true, undefined]);

      // Corrupt line before CHECKPOINT stops backward scan rather than pairing across the gap.
      yield* fs.writeFileString(
        transcriptFile,
        [
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "old",
          }),
          "{corrupt-gap",
          JSON.stringify({
            step_index: 3,
            type: "CHECKPOINT",
            status: "DONE",
            content: "# Summary",
          }),
        ].join("\n") + "\n",
      );
      expect(yield* checkBoth()).toEqual([
        false,
        true,
        { compactionId: "checkpoint:3", continuesReply: true },
      ]);

      // Failed or canceled CHECKPOINT fails closed for both helpers.
      for (const status of ["ERROR", "FAILED", "CANCELED", "CANCELLED"]) {
        yield* writeSteps([
          { step_index: 1, type: "GENERIC", status: "DONE", content: "ok" },
          { step_index: 2, type: "CHECKPOINT", status, content: "# Aborted" },
        ]);
        expect(yield* checkBoth()).toEqual([false, false, undefined]);
      }

      // Tool results, running/tool-calling planner steps, and terminal steps.
      yield* writeSteps([{ step_index: 1, type: "GENERIC", status: "DONE", content: "ok" }]);
      expect(yield* checkBoth()).toEqual([false, true, undefined]);

      yield* writeSteps([{ step_index: 1, type: "GENERIC", status: "ERROR", content: "err" }]);
      expect(yield* checkBoth()).toEqual([false, true, undefined]);

      yield* writeSteps([{ step_index: 1, type: "GENERIC", status: "CANCELED", content: "stop" }]);
      expect(yield* checkBoth()).toEqual([false, false, undefined]);

      yield* writeSteps([
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_command" }],
        },
      ]);
      expect(yield* checkBoth()).toEqual([false, true, undefined]);

      yield* writeSteps([{ step_index: 1, type: "PLANNER_RESPONSE", status: "RUNNING" }]);
      expect(yield* checkBoth()).toEqual([false, true, undefined]);

      for (const status of ["CANCELED", "ERROR", "FAILED"]) {
        yield* writeSteps([
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status,
            tool_calls: [{ name: "run_command" }],
          },
        ]);
        expect(yield* checkBoth()).toEqual([false, false, undefined]);
      }

      for (const terminal of [
        { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Final" },
        { step_index: 1, type: "ERROR_MESSAGE", status: "DONE", error: "503" },
        { step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "priority=MESSAGE_PRIORITY_LOW notice",
        },
      ]) {
        yield* writeSteps([terminal]);
        expect(yield* checkBoth()).toEqual([false, false, undefined]);
      }

      // High-priority SYSTEM_MESSAGE counts in both modes.
      yield* writeSteps([
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "priority=MESSAGE_PRIORITY_HIGH task-done",
        },
      ]);
      expect(yield* checkBoth()).toEqual([true, true, undefined]);

      // Corrupt trailing line fails closed rather than falling back to an earlier step.
      yield* fs.writeFileString(
        transcriptFile,
        `${JSON.stringify({ step_index: 1, type: "CHECKPOINT", status: "DONE" })}\n{not json\n`,
      );
      expect(yield* checkBoth()).toEqual([false, false, undefined]);

      // Exact 256 KiB tail boundary: keep a complete terminal PLANNER_RESPONSE before CHECKPOINT.
      const checkpointRow = `${JSON.stringify({ step_index: 3, type: "CHECKPOINT", status: "DONE" })}\n`;
      const plannerBase = JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "",
      });
      const padBytes =
        256 * 1024 - Buffer.byteLength(checkpointRow) - Buffer.byteLength(`${plannerBase}\n`);
      const plannerRow = `${JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "x".repeat(padBytes),
      })}\n`;
      expect(Buffer.byteLength(plannerRow) + Buffer.byteLength(checkpointRow)).toBe(256 * 1024);
      const prefixRow = `${JSON.stringify({ step_index: 1, type: "GENERIC", status: "DONE" })}\n`;
      yield* fs.writeFileString(transcriptFile, `${prefixRow}${plannerRow}${checkpointRow}`);
      expect(yield* checkBoth()).toEqual([
        false,
        false,
        { compactionId: "checkpoint:3", continuesReply: false },
      ]);

      // Unreadable transcript surfaces an I/O error instead of silently returning false.
      if (process.getuid?.() !== 0) {
        yield* fs.chmod(transcriptFile, 0o000);
        const exit = yield* Effect.exit(
          readAntigravityPendingReply({ profileDirectory, sessionId: ROOT, betweenSteps: true }),
        ).pipe(Effect.ensuring(fs.chmod(transcriptFile, 0o644).pipe(Effect.ignore)));
        expect(Exit.isFailure(exit)).toBe(true);
      }

      // Invalid session id and symlinked transcript fail closed.
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "oni-agy-pending-outside-" });
      const outsideFile = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(
        outsideFile,
        `${JSON.stringify({ step_index: 1, type: "CHECKPOINT", status: "DONE" })}\n`,
      );
      yield* fs.remove(transcriptFile);
      yield* fs.symlink(outsideFile, transcriptFile);
      expect(yield* checkBoth()).toEqual([false, false, undefined]);
      expect(
        yield* readAntigravityPendingCompaction({ profileDirectory, sessionId: "../escape" }),
      ).toBeUndefined();
    }),
  );

  it.effect("bounds readAntigravityIdleHold by runtime start time and maxAgeMillis", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "oni-agy-idle-hold-",
      });
      const brainRoot = path.join(profileDirectory, "antigravity-acp", "brain", ROOT);
      const transcriptFile = path.join(brainRoot, ".system_generated", "logs", "transcript.jsonl");
      const messagesDir = path.join(brainRoot, ".system_generated", "messages");
      const writeSteps = (steps: ReadonlyArray<Record<string, unknown>>) =>
        fs
          .makeDirectory(path.dirname(transcriptFile), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(
                transcriptFile,
                `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
              ),
            ),
          );
      const writeInbox = (name: string, payload: unknown) =>
        fs
          .makeDirectory(messagesDir, { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(path.join(messagesDir, name), JSON.stringify(payload)),
            ),
          );

      const baseMs = Date.parse("2026-12-16T10:00:00.500Z");
      yield* TestClock.setTime(baseMs + 5_000);
      const maxAgeMillis = 15 * 60 * 1000;
      const check = () =>
        readAntigravityIdleHold({
          profileDirectory,
          sessionId: ROOT,
          runtimeStartedAt: baseMs,
          maxAgeMillis,
        });

      // Same-second precision (`created_at` truncated to whole second) still holds when fresh.
      yield* writeSteps([
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-16T10:00:00Z",
        },
        {
          step_index: 2,
          type: "CHECKPOINT",
          status: "DONE",
          created_at: "2026-12-16T10:00:00Z",
        },
      ]);
      expect(yield* check()).toBe(true);

      // Step older than runtimeStartedAt does NOT hold.
      yield* writeSteps([
        {
          step_index: 2,
          type: "CHECKPOINT",
          status: "DONE",
          created_at: "2026-12-16T09:59:59Z",
        },
      ]);
      expect(yield* check()).toBe(false);

      // Future-stamped step (negative age after wall-clock jump back) does NOT hold.
      yield* writeSteps([
        {
          step_index: 2,
          type: "CHECKPOINT",
          status: "DONE",
          created_at: "2026-12-16T10:01:00Z",
        },
      ]);
      expect(yield* check()).toBe(false);

      // Untimed step fails closed.
      yield* writeSteps([{ step_index: 2, type: "CHECKPOINT", status: "DONE" }]);
      expect(yield* check()).toBe(false);

      // Fresh step expires once clock passes maxAgeMillis.
      yield* writeSteps([
        {
          step_index: 2,
          type: "CHECKPOINT",
          status: "DONE",
          created_at: "2026-12-16T10:00:05Z",
        },
      ]);
      expect(yield* check()).toBe(true);
      yield* TestClock.setTime(Date.parse("2026-12-16T10:15:05Z"));
      expect(yield* check()).toBe(false);

      // Fresh unread waking inbox message holds, stale or pre-runtime does not.
      yield* writeSteps([
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-16T10:00:06Z",
          content: "Done.",
        },
      ]);
      yield* TestClock.setTime(baseMs + 10_000);
      yield* writeInbox("stale.json", {
        id: "stale",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T09:59:50Z",
      });
      // Pre-runtime fractional inbox timestamp within the same second as runtimeStartedAt (.500Z).
      yield* writeInbox("pre-runtime-same-second.json", {
        id: "pre-runtime-same-second",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T10:00:00.120Z",
      });
      // Future-stamped inbox message (negative age) must not hold.
      yield* writeInbox("future.json", {
        id: "future",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T10:01:00.000Z",
      });
      expect(yield* check()).toBe(false);
      yield* fs.remove(path.join(messagesDir, "future.json"));
      yield* writeInbox("exact-start.json", {
        id: "exact-start",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T10:00:00.500Z",
      });
      expect(yield* check()).toBe(true);
      yield* fs.remove(path.join(messagesDir, "exact-start.json"));
      yield* writeInbox("fresh.json", {
        id: "fresh",
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T10:00:08Z",
      });
      expect(yield* check()).toBe(true);
      yield* TestClock.setTime(Date.parse("2026-12-16T10:15:08Z"));
      expect(yield* check()).toBe(false);

      // Untimed inbox message fails closed; unread message without id holds when fresh.
      yield* writeInbox("untimed.json", {
        id: "untimed",
        priority: "MESSAGE_PRIORITY_HIGH",
      });
      yield* TestClock.setTime(baseMs + 10_000);
      yield* fs.remove(path.join(messagesDir, "fresh.json"));
      expect(yield* check()).toBe(false);
      yield* writeInbox("no-id-fresh.json", {
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-16T10:00:08Z",
      });
      expect(yield* check()).toBe(true);

      // Invalid, zero, or NaN maxAgeMillis fails closed.
      for (const badAge of [0, -1, Number.NaN]) {
        expect(
          yield* readAntigravityIdleHold({
            profileDirectory,
            sessionId: ROOT,
            runtimeStartedAt: baseMs,
            maxAgeMillis: badAge,
          }),
        ).toBe(false);
      }
    }),
  );
});
