import { compactOniMcpToolOutput, runCodeItemOutput } from "@onicode/shared/toolOutput";
import { describe, expect, it } from "vite-plus/test";

import {
  oniToolResultIndicatesFailure,
  summarizeOniToolCalls,
  type OniToolSummaryCall,
} from "./oniToolSummary.ts";

function completed(input: unknown, output?: unknown): OniToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeOniToolCalls", () => {
  it("reads provider result envelopes without treating JSON in the message as result data", () => {
    const result = { messageId: "message-1", threadId: "actual-thread" };
    const json = JSON.stringify(result);
    const outputs = [
      result,
      { structuredContent: result },
      [{ type: "text", text: json }],
      { content: [{ text: { text: json } }], isError: false },
      json,
    ];
    const calls = outputs.map((output) =>
      completed(
        {
          toolName: "oni_thread_send",
          args: { threadId: "input-thread", message: '{"threadId":"fake"}' },
        },
        output,
      ),
    );
    expect(summarizeOniToolCalls("thread-send", calls).label).toBe("Sent 1 message to 1 thread");
    expect(
      summarizeOniToolCalls("thread-send", [
        completed({ toolName: "oni_thread_send", args: { threadId: "input-thread" } }),
        completed({ threadId: "input-thread" }),
      ]).label,
    ).toBe("Sent 2 messages to 1 thread");
  });

  it("counts the pull requests batch link and unlink calls changed", () => {
    const urls = ["https://github.com/o/r/pull/1", "https://github.com/o/r/pull/1", "not-a-pr"];
    const links = completed({ urls }, { linkedCount: 1 });
    expect(summarizeOniToolCalls("link-pr", [links, completed({ number: 3 })]).label).toBe(
      "Linked 2 pull requests",
    );
    expect(summarizeOniToolCalls("link-pr", [completed({ urls }, {})]).label).toBe(
      "Linked pull requests",
    );
    const batch = completed({ states: ["merged"] }, { unlinkedCount: 2 });
    expect(summarizeOniToolCalls("unlink-pr", [batch, completed({ number: 3 })]).label).toBe(
      "Unlinked 3 pull requests",
    );
    const uncounted = completed({ states: ["merged"] }, { isError: false });
    expect(summarizeOniToolCalls("unlink-pr", [uncounted]).label).toBe("Unlinked pull requests");
  });

  it("tells opened and merged pull requests from found ones and auto-merges", () => {
    const create = (created: boolean) => completed({ title: "t" }, { number: 1, created });
    expect(summarizeOniToolCalls("create-pr", [create(true)]).label).toBe("Opened 1 pull request");
    expect(summarizeOniToolCalls("create-pr", [create(false)]).label).toBe(
      "Found 1 open pull request",
    );
    expect(summarizeOniToolCalls("create-pr", [create(true), create(false)]).label).toBe(
      "Opened 1 pull request, found 1 open",
    );
    const merge = (auto: boolean, state: string) => completed({ auto }, { number: 1, state });
    expect(summarizeOniToolCalls("merge-pr", [merge(false, "merged")]).label).toBe(
      "Merged 1 pull request",
    );
    expect(summarizeOniToolCalls("merge-pr", [merge(false, "open")]).label).toBe(
      "Queued 1 pull request to merge",
    );
    expect(summarizeOniToolCalls("merge-pr", [merge(true, "open")]).label).toBe(
      "Queued 1 pull request to merge",
    );
    expect(
      summarizeOniToolCalls("merge-pr", [merge(true, "merged"), merge(true, "open")]).label,
    ).toBe("Merged 1 pull request, queued 1");
    expect(summarizeOniToolCalls("review-pr", [completed({ verdict: "approve" }, {})]).label).toBe(
      "Reviewed 1 pull request",
    );
  });

  it("tells installed and updated skills from previews and update checks", () => {
    const preview = completed({ source: "o/r" }, { preview: { token: "t", skills: [] } });
    const install = completed({ confirm: "t" }, { installed: ["deploy", "review"] });
    expect(summarizeOniToolCalls("skill-install", [preview]).label).toBe(
      "Previewed 1 skill source",
    );
    expect(summarizeOniToolCalls("skill-install", [preview, install]).label).toBe(
      "Installed 2 skills",
    );
    const check = completed({ slug: "deploy" }, { check: { slug: "deploy", upToDate: false } });
    const apply = completed({ slug: "deploy", apply: "t" }, { applied: true });
    expect(summarizeOniToolCalls("skill-update", [check]).label).toBe(
      "Checked 1 skill for updates",
    );
    expect(summarizeOniToolCalls("skill-update", [check, apply]).label).toBe("Updated 1 skill");
  });

  it("counts the checks a CI rerun restarted, and the ones the host refused", () => {
    const rerun = (...outcomes: boolean[]) =>
      completed(
        {},
        { checks: outcomes.map((outcome, index) => ({ name: `c${index}`, rerun: outcome })) },
      );
    expect(summarizeOniToolCalls("ci-rerun", [rerun(true, true)])).toEqual({
      label: "Re-ran 2 checks",
      failedCount: 0,
    });
    expect(summarizeOniToolCalls("ci-rerun", [rerun(true, false)])).toEqual({
      label: "Re-ran 1 check, 1 refused",
      failedCount: 1,
    });
    expect(summarizeOniToolCalls("ci-rerun", [rerun(false)])).toEqual({
      label: "Could not re-run 1 check",
      failedCount: 1,
    });
    expect(summarizeOniToolCalls("ci-rerun", [rerun()]).label).toBe(
      "Found no failed checks to re-run",
    );
  });

  it("preserves pull request summary outcomes after MCP tool output compaction", () => {
    const createExisting = completed(
      { title: "t" },
      compactOniMcpToolOutput("onicode.pull_request_create", {
        number: 1,
        repository: "o/r",
        url: "https://github.com/o/r/pull/1",
        created: false,
      }),
    );
    expect(summarizeOniToolCalls("create-pr", [createExisting]).label).toBe(
      "Found 1 open pull request",
    );

    const mergeQueued = completed(
      { auto: false },
      compactOniMcpToolOutput("onicode.pull_request_merge", { number: 1, state: "open" }),
    );
    const mergeLanded = completed(
      { auto: true },
      compactOniMcpToolOutput("onicode.pull_request_merge", { number: 2, state: "merged" }),
    );
    expect(summarizeOniToolCalls("merge-pr", [mergeQueued]).label).toBe(
      "Queued 1 pull request to merge",
    );
    expect(summarizeOniToolCalls("merge-pr", [mergeLanded]).label).toBe("Merged 1 pull request");

    const guidesMixed = completed(
      {},
      compactOniMcpToolOutput("onicode.write_pull_request_guides", {
        guides: [
          { number: 1, outcome: "started", detail: null },
          { number: 2, outcome: "failed", detail: "Guides disabled" },
        ],
      }),
    );
    expect(summarizeOniToolCalls("write-pr-guides", [guidesMixed])).toEqual({
      label: "Started 1 review guide, 1 failed",
      failedCount: 1,
    });

    const rerunMixed = completed(
      {},
      compactOniMcpToolOutput("onicode.ci_rerun", {
        checks: [
          { name: "test", rerun: true, detail: null },
          { name: "external", rerun: false, detail: "Cannot rerun" },
        ],
      }),
    );
    const rerunEmpty = completed({}, compactOniMcpToolOutput("onicode.ci_rerun", { checks: [] }));
    expect(summarizeOniToolCalls("ci-rerun", [rerunMixed])).toEqual({
      label: "Re-ran 1 check, 1 refused",
      failedCount: 1,
    });
    expect(summarizeOniToolCalls("ci-rerun", [rerunEmpty]).label).toBe(
      "Found no failed checks to re-run",
    );
  });

  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: OniToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeOniToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeOniToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeOniToolCalls("delegate", [completed({}, failedChild), completed({}, failedChild)]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeOniToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeOniToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });

  it("treats run_code ok: false envelopes and failed headers as failure without affecting other tools", () => {
    for (const failedOutput of [
      { isError: true },
      { ok: false },
      { ok: false, execId: "exec-1" },
      {
        isError: false,
        content: [{ type: "text", text: "[exit 1 · 0.20 s · exec-2]\nError: boom" }],
        _meta: { "io.onicode/runCode": { ok: false, execId: "exec-2" } },
      },
      "[exit 1 · 0.20 s · exec-3]\nError: boom",
      [{ type: "text", text: "[error · 0.10 s · exec-4]\nOniError internal: boom" }],
      "[timed out · 30.00 s · exec-5]\nTimed out.",
      "[exit 1 · 0.20 s]\nError: legacy",
    ]) {
      expect(summarizeOniToolCalls("run-code", [completed({ code: "x" }, failedOutput)])).toEqual({
        label: "Tried to run 1 script",
        failedCount: 1,
      });
    }
    for (const okOutput of [
      "[ok · 0.10 s · exec-6]\n1",
      "[running · exec-7 · detached]\nThe script runs on in the background.",
      "[queued · exec-8 · background]",
    ]) {
      expect(summarizeOniToolCalls("run-code", [completed({ code: "x" }, okOutput)])).toEqual({
        label: "Ran 1 script",
        failedCount: 0,
      });
    }
    // New rows stored with status "failed" and omitted output still summarize as failed.
    expect(
      summarizeOniToolCalls("run-code", [
        { input: { code: "x" }, output: undefined, outcome: "failed" },
      ]),
    ).toEqual({
      label: "Tried to run 1 script",
      failedCount: 1,
    });
    // Non-run_code tools returning `{ ok: false }` without a run_code envelope stay non-failed.
    expect(oniToolResultIndicatesFailure({ ok: false })).toBe(false);
    expect(
      summarizeOniToolCalls("thread-send", [
        completed({ threadId: "t1" }, { ok: false, threadId: "t1" }),
      ]),
    ).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 0,
    });
    // Stopped run_code results (raw, envelope, item output, or compacted) are interrupted, not failed.
    const stoppedEnvelope = {
      ok: false,
      execId: "exec-10",
      error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
    };
    const stoppedItemOutput = runCodeItemOutput(
      "[stopped · 0.10 s · exec-10]\nStopped.",
      stoppedEnvelope,
    );
    const legacyStoppedWithIsError = {
      isError: true,
      content: [{ type: "text", text: "[stopped · 0.10 s · exec-11]\nStopped." }],
      _meta: {
        "io.onicode/runCode": {
          ok: false,
          execId: "exec-11",
          error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
        },
      },
    };
    const legacyJsonStopped = [
      {
        type: "text",
        text: JSON.stringify({
          ok: false,
          execId: "exec-12",
          error: { code: "unavailable", message: "Stopped.", reason: "stopped" },
        }),
      },
    ];
    for (const stoppedOutput of [
      "[stopped · 0.10 s · exec-9]\nStopped.",
      stoppedEnvelope,
      stoppedItemOutput,
      legacyStoppedWithIsError,
      legacyJsonStopped,
      compactOniMcpToolOutput("onicode.run_code", stoppedItemOutput),
    ]) {
      expect(oniToolResultIndicatesFailure(stoppedOutput)).toBe(false);
      expect(oniToolResultIndicatesFailure(stoppedOutput, "run-code")).toBe(false);
    }
    // Legacy header without execId is detected only when the caller identifies the action as run-code.
    expect(oniToolResultIndicatesFailure("[exit 1 · 0.20 s]\nError: legacy", "run-code")).toBe(
      true,
    );
    expect(oniToolResultIndicatesFailure("[exit 1 · 0.20 s]\nError: legacy")).toBe(false);
  });
});
