import { ONICODE_MCP_TOOL_NAMES } from "@onicode/shared/oniMcpToolPresentation";
import { describe, expect, it } from "vite-plus/test";

import { projectTurnItemForWire } from "../orchestration-v2/WireProjection.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import {
  classifyRuntimeCodeModeOp,
  codeModeSummarySourceKind,
  ONI_OP_PRESENTATION_TOOLS,
  OP_PRESENTATION_TOOL_OVERRIDES,
  summarizeRunCodeInput,
} from "./scriptSummary.ts";

describe("scriptSummary", () => {
  it("extracts oni.* ops with PR/MR numbers, destructuring, and specialized presentation tool ids", () => {
    const singlePr = summarizeRunCodeInput({
      code: `const pr = await oni.pullRequests.read({ number: 42, include: ["checks"] });\nreturn pr;`,
    });
    expect(singlePr?.actions).toEqual([
      {
        kind: "oni_op",
        op: "oni.pullRequests.read",
        tool: "pull_request_read",
        pullRequestNumber: 42,
      },
    ]);
    expect(singlePr?.totalActions).toBe(1);
    expect(singlePr?.codeHash).toMatch(/^[0-9a-f]{12}$/);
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
        changeRequestKind: "PR",
      },
    ]);

    const destructuredLeaf = summarizeRunCodeInput({
      code: `const { read } = oni.pullRequests;\nreturn await read({ url: "https://gitlab.com/org/repo/-/merge_requests/77" });`,
    });
    expect(destructuredLeaf?.actions).toEqual([
      {
        kind: "oni_op",
        op: "oni.pullRequests.read",
        tool: "pull_request_read",
        pullRequestNumber: 77,
        changeRequestKind: "MR",
      },
    ]);

    const splitOps = summarizeRunCodeInput({
      code: `await oni.queue.list({});\nawait oni.threads.transfer.fork({});\nawait oni.schedules.update({});`,
    });
    expect(splitOps?.actions.map((action) => action.tool)).toEqual([
      "oni_queue_list",
      "oni_thread_fork",
      "update_scheduled_task",
    ]);
  });

  it("tracks surface variable bindings and respects lexical shadowing", () => {
    const browserSummary = summarizeRunCodeInput({
      code: `
        const page = await browser.newPage("http://localhost:3000/settings?secret=123");
        await page.getByRole("button", { name: "Save" }).click();
        image(await page.screenshot());
        {
          const page = otherThing();
          page.click();
        }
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

  it("extracts Bun shell programs across wrappers, safely strips URL credentials/prefixes, and reads fs basenames", () => {
    const summary = summarizeRunCodeInput({
      code: `
        import { $ } from "bun";
        import { readFile } from "node:fs/promises";
        const status = await $\`FOO=1 sudo -u root env -u BAR /usr/bin/git status -s\`.text();
        const resp = await fetch("https://user:pass@api.github.com/repos/a/b?token=abc");
        const resp2 = await fetch(\`https://docs.example.com/v1/\${id}\`);
        const pkg = await Bun.file("/Users/dev/project/package.json").json();
        const cfg = await readFile("./config/settings.json", "utf8");
        return { status, ok: resp.ok, ok2: resp2.ok, pkg, cfg };
      `,
    });
    expect(summary?.actions).toEqual([
      { kind: "shell", op: "Bun.$", verb: "run", target: "git" },
      { kind: "fetch", op: "fetch", verb: "fetch", target: "api.github.com" },
      { kind: "fetch", op: "fetch", verb: "fetch", target: "docs.example.com" },
      { kind: "fs", op: "Bun.file", verb: "read", target: "package.json" },
      { kind: "fs", op: "fs.readFile", verb: "read", target: "settings.json" },
    ]);
  });

  it("never leaks interpolated template credentials or treats unimported $ as Bun shell", () => {
    const leaky = summarizeRunCodeInput({
      code: `
        const $ = (s: TemplateStringsArray) => s[0];
        const tag = $\`echo hi\`;
        await fetch(\`https://api_key:\${secret}@api.example.com/v1\`);
        await fetch(\`https://api.\${domain}/v1\`);
        return tag;
      `,
    });
    expect(leaky?.actions).toEqual([{ kind: "fetch", op: "fetch", verb: "fetch" }]);
  });

  it("prefers explicit title or toolSummary and falls back to clean leading comments (including >128KB scripts)", () => {
    const explicit = summarizeRunCodeInput({
      code: `// Comment that should not win\nconst x = 1 + 2;\nreturn x;`,
      title: "Compute release checksums",
    });
    expect(explicit?.title).toBe("Compute release checksums");
    expect(explicit?.explicitTitle).toBe(true);
    expect(codeModeSummarySourceKind(explicit)).toBe("title");

    const agySummary = summarizeRunCodeInput({
      code: `return 1 + 1;`,
      toolSummary: "Quick math check",
    });
    expect(agySummary?.title).toBe("Quick math check");
    expect(agySummary?.explicitTitle).toBe(true);

    const commentOnly = summarizeRunCodeInput({
      code: `// @ts-ignore\n// Compare lockfile dependencies across apps\nconst a = 1;\nreturn a;`,
    });
    expect(commentOnly?.title).toBe("Compare lockfile dependencies across apps");
    expect(commentOnly?.explicitTitle).toBe(false);
    expect(codeModeSummarySourceKind(commentOnly)).toBe("comment");

    const oversized = summarizeRunCodeInput({
      code: `// Parse huge fixture payload\nconst big = "${"a".repeat(140_000)}";\nreturn big.length;`,
    });
    expect(oversized?.title).toBe("Parse huge fixture payload");
    expect(oversized?.actions).toEqual([]);
  });

  it("deduplicates repeated actions and handles syntax errors safely", () => {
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
    expect(broken?.title).toBe("Broken draft");
    expect(broken?.explicitTitle).toBe(true);
    expect(broken?.actions).toEqual([]);
  });

  it("classifies live runtime gate ops using real UI surface payload shapes without leaking typed text", () => {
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
      changeRequestKind: "MR",
    });

    expect(classifyRuntimeCodeModeOp("mcp.jm360-mcp.call", { name: "cf_workers_list" })).toEqual({
      kind: "mcp",
      op: "mcp.jm360-mcp.call",
      server: "jm360-mcp",
      target: "cf_workers_list",
    });

    expect(
      classifyRuntimeCodeModeOp("browser.page.goto", {
        root: { kind: "tab", tab: "tab-1" },
        args: ["https://docs.example.com/guide?token=secret"],
      }),
    ).toEqual({
      kind: "browser",
      op: "browser.page.goto",
      verb: "navigate",
      target: "docs.example.com",
    });

    expect(
      classifyRuntimeCodeModeOp("browser.locator.click", {
        expr: {
          surface: "browser",
          root: { kind: "tab", tab: "tab-1" },
          steps: [{ k: "role", role: "button", name: { s: "Submit" } }],
        },
        args: [],
      }),
    ).toEqual({
      kind: "browser",
      op: "browser.locator.click",
      verb: "click",
      target: "Submit",
    });

    // Never leak typed secrets from fill/type ops.
    expect(
      classifyRuntimeCodeModeOp("browser.locator.fill", {
        expr: {
          surface: "browser",
          root: { kind: "tab", tab: "tab-1" },
          steps: [{ k: "label", m: { s: "Password" } }],
        },
        args: ["super-secret-password"],
      }),
    ).toEqual({
      kind: "browser",
      op: "browser.locator.fill",
      verb: "fill",
    });

    expect(
      classifyRuntimeCodeModeOp("device.launch", { args: ["com.onicode.app", { relaunch: true }] }),
    ).toEqual({
      kind: "device",
      op: "device.launch",
      verb: "launch",
      target: "com.onicode.app",
    });

    expect(
      classifyRuntimeCodeModeOp("computer.app.press", {
        root: { kind: "app", app: "Slack" },
        args: ["Enter"],
      }),
    ).toEqual({
      kind: "computer",
      op: "computer.app.press",
      verb: "interact",
      target: "Slack",
    });

    expect(classifyRuntimeCodeModeOp("computer.tools.launch_app", { app_name: "Safari" })).toEqual({
      kind: "computer",
      op: "computer.tools.launch_app",
      verb: "launch",
      target: "Safari",
    });
  });

  it("keeps ONI_OP_PRESENTATION_TOOLS in sync with CODE_MODE_OP_CATALOGUE and ONICODE_MCP_TOOL_NAMES", () => {
    const missing = CODE_MODE_OP_CATALOGUE.filter(
      (entry) =>
        entry.op.startsWith("oni.") &&
        !entry.op.startsWith("oni.exec.") &&
        !entry.op.startsWith("oni.state.") &&
        entry.op !== "oni.images.bytes" &&
        !(entry.op in ONI_OP_PRESENTATION_TOOLS),
    ).map((entry) => entry.op);
    expect(missing).toEqual([]);

    const unknownTools = Object.entries(ONI_OP_PRESENTATION_TOOLS)
      .filter(([, tool]) => !ONICODE_MCP_TOOL_NAMES.has(tool))
      .map(([op, tool]) => `${op} -> ${tool}`);
    expect(unknownTools).toEqual([]);

    const mismatchedOverrides = CODE_MODE_OP_CATALOGUE.filter((entry) => {
      const mapped = ONI_OP_PRESENTATION_TOOLS[entry.op];
      if (mapped === undefined || mapped === entry.tool) return false;
      return OP_PRESENTATION_TOOL_OVERRIDES[entry.op] !== mapped;
    }).map((entry) => entry.op);
    expect(mismatchedOverrides).toEqual([]);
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

  it("bounds oversized MCP server and tool identifiers in compact AST summaries", () => {
    const hugeServer = "s".repeat(5_000);
    const hugeTool = "t".repeat(5_000);
    const hugeServerSummary = summarizeRunCodeInput({
      code: `await mcp["${hugeServer}"].search({ query: "x" });`,
    });
    expect(hugeServerSummary?.actions[0]).toEqual({
      kind: "mcp",
      op: "mcp",
    });

    const hugeToolSummary = summarizeRunCodeInput({
      code: `await mcp.linear["${hugeTool}"]({});`,
    });
    expect(hugeToolSummary?.actions[0]?.op).toBe("mcp.linear");
    expect(hugeToolSummary?.actions[0]?.server).toBe("linear");
    expect((hugeToolSummary?.actions[0]?.target?.length ?? 0) <= 48).toBe(true);

    // Non-MCP oversized literal member names are also bounded across all action kinds.
    const hugeOniSummary = summarizeRunCodeInput({
      code: `await oni["${"x".repeat(5_000)}"]();`,
    });
    expect(hugeOniSummary?.actions[0]).toEqual({
      kind: "oni_op",
      op: "oni",
    });

    // Oversized scripts with multi-line block comments lacking leading `*` keep their title.
    const hugeBlockComment = `/*\nCompare lockfiles\n*/\nconst pad = "${"y".repeat(140_000)}";`;
    expect(summarizeRunCodeInput({ code: hugeBlockComment })?.title).toBe("Compare lockfiles");
  });

  it("unwraps .$raw calls on MCP tools in both static AST and runtime summaries", () => {
    const astSummary = summarizeRunCodeInput({
      code: `
        await mcp.linear.list_issues.$raw({ team: "eng" });
        const jm = mcp["jm360-mcp"];
        await jm.call.$raw({ name: "sentry_issues" });
        const fn = mcp.linear.create_issue;
        await fn.$raw({ title: "bug" });
      `,
    });
    expect(astSummary?.actions).toEqual([
      {
        kind: "mcp",
        op: "mcp.linear.list_issues",
        server: "linear",
        target: "list_issues",
      },
      {
        kind: "mcp",
        op: "mcp.jm360-mcp.call",
        server: "jm360-mcp",
        target: "sentry_issues",
      },
      {
        kind: "mcp",
        op: "mcp.linear.create_issue",
        server: "linear",
        target: "create_issue",
      },
    ]);

    expect(classifyRuntimeCodeModeOp("mcp.linear.$raw.list_issues", {})).toEqual({
      kind: "mcp",
      op: "mcp.linear.list_issues",
      server: "linear",
      target: "list_issues",
    });

    expect(
      classifyRuntimeCodeModeOp("mcp.jm360-mcp.$raw.call", { name: "cf_workers_list" }),
    ).toEqual({
      kind: "mcp",
      op: "mcp.jm360-mcp.call",
      server: "jm360-mcp",
      target: "cf_workers_list",
    });
  });
});
