import { describe, expect, it } from "@effect/vitest";
import { ONICODE_MCP_TOOL_NAMES } from "@onicode/shared/oniMcpToolPresentation";
import * as Schema from "effect/Schema";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import {
  CODE_MODE_BUILT_IN_TOOLS,
  CODE_MODE_NOT_IN_CODE_MODE,
  CODE_MODE_OP_ROW_METAS,
  CODE_MODE_OP_ROWS,
  CODE_MODE_PUBLISH_SINK_TOOLS,
  CODE_MODE_TAINT_SOURCE_TOOLS,
} from "./codeModeOps.ts";
import { BROWSER_OPS } from "./ui/browserSurface.ts";

const fieldsOf = (schema: Schema.Top) =>
  (schema as Schema.Top & { readonly fields?: Readonly<Record<string, Schema.Top>> }).fields ?? {};

const jsonKeysOf = (schema: Schema.Top) => {
  const document = Schema.toJsonSchemaDocument(schema).schema as {
    readonly properties?: Record<string, unknown>;
  };
  return Object.keys(document.properties ?? {});
};

/** The arguments a script passes to each row with fixed keys; `fixed` completes them. */
const FIXED_ROW_ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  "oni.tasks.status": { taskId: "task-1" },
  "oni.tasks.acknowledge": { taskId: "task-1" },
  "oni.threads.read": { threadId: "thread-1" },
  "oni.threads.readAndAcknowledge": { threadId: "thread-1" },
  "oni.threads.rename": { threadId: "thread-1", title: "New title" },
  "oni.threads.regenerateTitle": { threadId: "thread-1" },
  "oni.threads.transfer.fork": { threadId: "thread-1" },
  "oni.threads.transfer.mergeBack": { threadId: "thread-1" },
  "oni.threads.transfer.status": { threadId: "thread-1" },
  "oni.threads.organize.pin": { threadId: "thread-1" },
  "oni.threads.organize.unpin": { threadId: "thread-1" },
  "oni.threads.organize.snooze": { threadId: "thread-1", snoozedUntil: "2026-12-07T09:00:00Z" },
  "oni.threads.organize.unsnooze": { threadId: "thread-1" },
  "oni.threads.organize.settle": { threadId: "thread-1" },
  "oni.threads.organize.unsettle": { threadId: "thread-1" },
  "oni.threads.organize.archive": { threadId: "thread-1" },
  "oni.threads.organize.unarchive": { threadId: "thread-1" },
  "oni.threads.organize.markUnread": { threadId: "thread-1" },
  "oni.pendingRequests.list": {},
  "oni.pendingRequests.read": { requestId: "request-1" },
  "oni.pendingRequests.respond": { requestId: "request-1", decision: "accept" },
  "oni.queue.list": {},
  "oni.queue.read": { messageId: "message-1" },
  "oni.queue.edit": { messageId: "message-1", text: "edited" },
  "oni.queue.cancel": { messageId: "message-1" },
  "oni.queue.reorder": { messageId: "message-1", position: 0 },
  "oni.queue.promoteToSteer": { messageId: "message-1" },
  "oni.mcpServers.remove": { name: "server-1" },
  "oni.preview.snapshot": {},
  "oni.preview.saveSnapshot": {},
};

describe("code mode op rows", () => {
  it("covers every Onicode MCP tool with an op or a reason", () => {
    const missing = [...ONICODE_MCP_TOOL_NAMES].filter(
      (tool) =>
        !CODE_MODE_COVERED_TOOLS.has(tool) && CODE_MODE_NOT_IN_CODE_MODE[tool] === undefined,
    );
    expect(missing).toEqual([]);
  });

  it("names each op once and each tool from the built-in toolkits", () => {
    const names = CODE_MODE_OP_ROWS.map((row) => row.op);
    expect(new Set(names).size).toBe(names.length);
    for (const row of CODE_MODE_OP_ROWS) expect(CODE_MODE_BUILT_IN_TOOLS[row.tool]).toBeDefined();
  });

  it.each([
    ["oni.preview.snapshot", "read"],
    ["oni.preview.saveSnapshot", "write"],
    ["oni.threads.read", "read"],
    ["oni.threads.readAndAcknowledge", "write"],
    ["oni.tasks.status", "read"],
    ["oni.tasks.acknowledge", "write"],
    ["oni.threads.wait", "read"],
    ["oni.threads.send", "write"],
    ["oni.html.preview", "read"],
    ["oni.html.render", "write"],
  ])("%s is a %s", (op, access) => {
    expect(CODE_MODE_OP_ROWS.find((row) => row.op === op)?.access).toBe(access);
  });

  it("hides every fixed key from the script and the docs, and the full call decodes", () => {
    const withFixed = CODE_MODE_OP_ROWS.filter((row) => row.fixed !== undefined);
    expect(withFixed.map((row) => row.op).toSorted()).toEqual(
      Object.keys(FIXED_ROW_ARGS).toSorted(),
    );
    for (const row of withFixed) {
      const parameters = CODE_MODE_BUILT_IN_TOOLS[row.tool]!.parametersSchema as Schema.Top;
      const meta = CODE_MODE_OP_ROW_METAS.find((entry) => entry.op === row.op)!;
      for (const key of Object.keys(row.fixed!)) {
        expect(jsonKeysOf(parameters), `${row.op} ${key}`).toContain(key);
        expect(jsonKeysOf(row.docsSchema), `${row.op} ${key}`).not.toContain(key);
        expect(jsonKeysOf(meta.inputSchema), `${row.op} ${key}`).not.toContain(key);
      }
      const args: unknown = { ...FIXED_ROW_ARGS[row.op], ...row.fixed };
      // oxlint-disable-next-line onicode/no-inline-schema-compile -- one schema per row, decoded once
      const decoded = Schema.decodeUnknownExit(
        Schema.toCodecJson(parameters) as unknown as Schema.Codec<unknown>,
      )(args);
      expect(decoded._tag, `${row.op}: ${JSON.stringify(args)}`).toBe("Success");
    }
  });

  it.each([["oni.theme.read", "guide"]])(
    "%s types its result without %s, the direct call's guidance",
    (op, key) => {
      const row = CODE_MODE_OP_ROWS.find((entry) => entry.op === op)!;
      expect(row.omitResult).toEqual([key]);
      expect(jsonKeysOf(CODE_MODE_BUILT_IN_TOOLS[row.tool]!.successSchema as Schema.Top)).toContain(
        key,
      );
      expect(jsonKeysOf(row.docsResultSchema)).not.toContain(key);
    },
  );

  it("keeps every field that writes out of the read side of oni_thread_configure", () => {
    const row = CODE_MODE_OP_ROWS.find((entry) => entry.op === "oni.threads.configuration")!;
    const writes = Object.keys(
      fieldsOf(CODE_MODE_BUILT_IN_TOOLS[row.tool]!.parametersSchema as Schema.Top),
    ).filter((key) => key !== "environmentId" && key !== "threadId");
    expect(writes.length).toBeGreaterThan(0);
    for (const key of writes) expect(jsonKeysOf(row.docsSchema), key).not.toContain(key);
  });

  it("keeps each kept parameter's own schema, checks included", () => {
    for (const row of CODE_MODE_OP_ROWS) {
      const parameters = fieldsOf(
        CODE_MODE_BUILT_IN_TOOLS[row.tool]!.parametersSchema as Schema.Top,
      );
      for (const [key, schema] of Object.entries(fieldsOf(row.docsSchema))) {
        if (row.op === "oni.mcpServers.set" && key === "server") continue;
        expect(schema, `${row.op} ${key}`).toBe(parameters[key]);
      }
    }
  });

  it("flags exactly the taint sources and publish sinks", () => {
    const sources = CODE_MODE_OP_ROW_METAS.filter((meta) => meta.taintSource === true);
    const sinks = CODE_MODE_OP_ROW_METAS.filter((meta) => meta.publishSink === true);
    expect(sources.map((meta) => meta.op).toSorted()).toEqual([
      "oni.ci.logs",
      "oni.issues.list",
      "oni.issues.read",
      "oni.pullRequests.list",
      "oni.pullRequests.read",
      "oni.threads.read",
      "oni.threads.readAndAcknowledge",
      "oni.threads.search",
    ]);
    expect(new Set(sinks.map((meta) => meta.tool))).toEqual(CODE_MODE_PUBLISH_SINK_TOOLS);
    for (const tool of [...CODE_MODE_TAINT_SOURCE_TOOLS, ...CODE_MODE_PUBLISH_SINK_TOOLS]) {
      expect(CODE_MODE_BUILT_IN_TOOLS[tool], tool).toBeDefined();
    }
    // Device, desktop and preview reads show the user's own apps and dev servers.
    for (const meta of sources) {
      expect(meta.op.startsWith("oni.preview.") || meta.op.startsWith("oni.device.")).toBe(false);
    }
    // A sink always writes, so the plan and approval rows already see it.
    for (const meta of sinks) expect(meta.access, meta.op).toBe("write");
    // Of the UI surfaces, only browser ops are sources: device and desktop show the user's apps.
    const uiSources = CODE_MODE_OP_CATALOGUE.filter(
      (meta) => meta.taintSource === true && !meta.op.startsWith("oni."),
    );
    for (const meta of uiSources) expect(meta.op.startsWith("browser."), meta.op).toBe(true);
    // Every browser op that returns page content is one, writes included; these return none.
    expect(
      BROWSER_OPS.filter((op) => op.taintSource !== true)
        .map((op) => op.op)
        .toSorted(),
    ).toEqual([
      "browser.newPage",
      "browser.page.close",
      "browser.page.keyboard.down",
      "browser.page.keyboard.press",
      "browser.page.keyboard.type",
      "browser.page.keyboard.up",
      "browser.page.setDialogPolicy",
    ]);
    for (const op of [
      "browser.obu.evaluate",
      "browser.obu.setState",
      "browser.page.goto",
      "browser.locator.selectOption",
      "browser.locator.click",
    ])
      expect(
        uiSources.map((meta) => meta.op),
        op,
      ).toContain(op);
  });
});
