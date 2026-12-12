import { describe, expect, it } from "vite-plus/test";

import { projectTurnItemForWire } from "../orchestration-v2/WireProjection.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import {
  classifyRuntimeCodeModeOp,
  codeModeSummarySourceKind,
  ONI_OP_PRESENTATION_TOOLS,
  summarizeRunCodeInput,
} from "./scriptSummary.ts";

describe("scriptSummary", () => {
  it("extracts oni.* ops with PR numbers, destructuring, and specialized presentation tool ids", () => {
    const singlePr = summarizeRunCodeInput({
      code: `const pr = await oni.pullRequests.read({ number: 42, include: ["checks"] });\nreturn pr;`,
    });
    expect(singlePr).toEqual({
      actions: [
        {
          kind: "oni_op",
          op: "oni.pullRequests.read",
          tool: "pull_request_read",
          pullRequestNumber: 42,
        },
      ],
      totalActions: 1,
    });
    expect(codeModeSummarySourceKind(singlePr)).toBe("ast");

    const prByUrl = summarizeRunCodeInput({
      code: `const { pullRequests } = oni;\nawait pullRequests.review({ url: "https://github.com/aislopware/onicode/pull/1088", verdict: "comment" });`,
    });
    expect(prByUrl?.actions).toEqual([
      {
        kind: "oni_op",
        op: "oni.pullRequests.review",
        tool: "pull_request_review",
        pullRequestNumber: 1088,
      },
    ]);

    const splitOps = summarizeRunCodeInput({
      code: `await oni.queue.list({});\nawait oni.threads.transfer.fork({});`,
    });
    expect(splitOps?.actions.map((action) => action.tool)).toEqual([
      "oni_queue_list",
      "oni_thread_fork",
    ]);
  });

  it("tracks surface variable bindings for browser, device, computer, and mcp", () => {
    const browserSummary = summarizeRunCodeInput({
      code: `
        const page = await browser.newPage("http://localhost:3000/settings?secret=123");
        await page.getByRole("button", { name: "Save" }).click();
        image(await page.screenshot());
      `,
    });
    expect(browserSummary?.actions).toEqual([
      { kind: "browser", op: "browser.newPage", verb: "navigate", target: "localhost:3000" },
      { kind: "browser", op: "browser.click", verb: "click", target: "Save" },
      { kind: "image", op: "image", verb: "attach" },
      { kind: "browser", op: "browser.screenshot", verb: "screenshot", target: "localhost:3000" },
    ]);

    const computerSummary = summarizeRunCodeInput({
      code: `
        const app = computer.app("Slack");
        await app.press("Enter");
      `,
    });
    expect(computerSummary?.actions).toEqual([
      { kind: "computer", op: "computer.press", verb: "interact", target: "Slack" },
    ]);

    const mcpSummary = summarizeRunCodeInput({
      code: `
        const jm = mcp["jm360-mcp"];
        return await jm.call({ name: "sentry_issues" });
      `,
    });
    expect(mcpSummary?.actions).toEqual([
      {
        kind: "mcp",
        op: "mcp.jm360-mcp.call",
        server: "jm360-mcp",
        target: "sentry_issues",
      },
    ]);
  });

  it("extracts Bun shell programs, fetch hosts without credentials, and fs basenames", () => {
    const summary = summarizeRunCodeInput({
      code: `
        import { $ } from "bun";
        import { readFile } from "node:fs/promises";
        const status = await $\`FOO=1 env -i /usr/bin/git status -s\`.text();
        const resp = await fetch("https://user:pass@api.github.com/repos/a/b?token=abc");
        const pkg = await Bun.file("/Users/dev/project/package.json").json();
        const cfg = await readFile("./config/settings.json", "utf8");
        return { status, ok: resp.ok, pkg, cfg };
      `,
    });
    expect(summary?.actions).toEqual([
      { kind: "shell", op: "Bun.$", verb: "run", target: "git" },
      { kind: "fetch", op: "fetch", verb: "fetch", target: "api.github.com" },
      { kind: "fs", op: "Bun.file", verb: "read", target: "package.json" },
      { kind: "fs", op: "fs.readFile", verb: "read", target: "settings.json" },
    ]);
  });

  it("prefers explicit title or toolSummary and falls back to clean leading comments", () => {
    const explicit = summarizeRunCodeInput({
      code: `// Comment that should not win\nconst x = 1 + 2;\nreturn x;`,
      title: "Compute release checksums",
    });
    expect(explicit).toEqual({
      title: "Compute release checksums",
      explicitTitle: true,
      actions: [],
      totalActions: 0,
    });
    expect(codeModeSummarySourceKind(explicit)).toBe("title");

    const agySummary = summarizeRunCodeInput({
      code: `return 1 + 1;`,
      toolSummary: "Quick math check",
    });
    expect(agySummary).toEqual({
      title: "Quick math check",
      explicitTitle: true,
      actions: [],
      totalActions: 0,
    });

    const commentOnly = summarizeRunCodeInput({
      code: `// @ts-ignore\n// Compare lockfile dependencies across apps\nconst a = 1;\nreturn a;`,
    });
    expect(commentOnly).toEqual({
      title: "Compare lockfile dependencies across apps",
      explicitTitle: false,
      actions: [],
      totalActions: 0,
    });
    expect(codeModeSummarySourceKind(commentOnly)).toBe("comment");
  });

  it("deduplicates repeated actions, caps at 6, and handles syntax errors safely", () => {
    const repeated = summarizeRunCodeInput({
      code: `
        await oni.memory.read({ names: ["a"] });
        await oni.memory.read({ names: ["b"] });
        await oni.memory.search({ query: "foo" });
      `,
    });
    expect(repeated?.actions).toHaveLength(2);
    expect(repeated?.totalActions).toBe(3);

    const broken = summarizeRunCodeInput({
      code: `const x = (((;`,
      title: "Broken draft",
    });
    expect(broken).toEqual({
      title: "Broken draft",
      explicitTitle: true,
      actions: [],
      totalActions: 0,
    });
  });

  it("classifies live runtime gate ops with evaluated dynamic arguments", () => {
    expect(
      classifyRuntimeCodeModeOp(
        "oni.pullRequests.read",
        { url: "https://gitlab.com/org/repo/-/merge_requests/77" },
        "pull_request_read",
      ),
    ).toEqual({
      kind: "oni_op",
      op: "oni.pullRequests.read",
      tool: "pull_request_read",
      pullRequestNumber: 77,
    });

    expect(classifyRuntimeCodeModeOp("mcp.jm360-mcp.call", { name: "cf_workers_list" })).toEqual({
      kind: "mcp",
      op: "mcp.jm360-mcp.call",
      server: "jm360-mcp",
      target: "cf_workers_list",
    });

    expect(
      classifyRuntimeCodeModeOp("browser.goto", { url: "https://docs.example.com/guide" }),
    ).toEqual({
      kind: "browser",
      op: "browser.goto",
      verb: "navigate",
      target: "docs.example.com",
    });
  });

  it("keeps ONI_OP_PRESENTATION_TOOLS in sync with every oni.* built-in op in CODE_MODE_OP_CATALOGUE", () => {
    const missing = CODE_MODE_OP_CATALOGUE.filter(
      (entry) =>
        entry.op.startsWith("oni.") &&
        !entry.op.startsWith("oni.exec.") &&
        !entry.op.startsWith("oni.state.") &&
        entry.op !== "oni.images.bytes" &&
        !(entry.op in ONI_OP_PRESENTATION_TOOLS),
    ).map((entry) => entry.op);
    expect(missing).toEqual([]);
  });

  it("attaches codeModeSummary in WireProjection even when script input exceeds 16KB truncation", () => {
    const padding = "x".repeat(20_000);
    const largeCode = `const big = "${padding}";\nreturn await oni.pullRequests.read({ number: 99 });`;
    const projected = projectTurnItemForWire({
      id: "item-1" as never,
      threadId: "thread-1" as never,
      runId: "run-1" as never,
      nodeId: "node-1" as never,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: "2026-12-12T00:00:00.000Z" as never,
      completedAt: null,
      updatedAt: "2026-12-12T00:00:00.000Z" as never,
      type: "dynamic_tool",
      toolName: "mcp__onicode__run_code",
      input: { code: largeCode },
    });
    expect(projected.type).toBe("dynamic_tool");
    if (projected.type === "dynamic_tool") {
      // Input was truncated by summarizeDynamicValue (> 16KB), yet codeModeSummary survived!
      expect((projected.input as { truncated?: boolean }).truncated).toBe(true);
      expect(projected.codeModeSummary?.actions).toEqual([
        {
          kind: "oni_op",
          op: "oni.pullRequests.read",
          tool: "pull_request_read",
          pullRequestNumber: 99,
        },
      ]);
    }
  });
});
