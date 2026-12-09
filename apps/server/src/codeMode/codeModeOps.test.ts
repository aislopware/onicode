import { describe, expect, it } from "@effect/vitest";
import { ONICODE_MCP_TOOL_NAMES } from "@onicode/shared/oniMcpToolPresentation";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import { McpSchema } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { BUILT_IN_TOOLKITS } from "../mcp/builtInToolkits.ts";

import { CODE_MODE_COVERED_TOOLS, CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import { CODE_MODE_OP_SHIMS } from "./codeModeOpShims.ts";
import {
  CODE_MODE_BUILT_IN_TOOLS,
  CODE_MODE_NOT_IN_CODE_MODE,
  CODE_MODE_OP_ROW_METAS,
  CODE_MODE_OP_ROWS,
} from "./codeModeOps.ts";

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
  "oni.plugins.rescan": {},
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
    for (const row of CODE_MODE_OP_ROWS) {
      expect(CODE_MODE_BUILT_IN_TOOLS[row.tool]).toBeDefined();
      // Direct calls need presentation, result capture and permission rules too.
      expect(ONICODE_MCP_TOOL_NAMES.has(row.tool), row.tool).toBe(true);
      // No thread's script could ever call it.
      const annotations = CODE_MODE_BUILT_IN_TOOLS[row.tool]!.annotations;
      expect(Context.getOrUndefined(annotations, McpSchema.EnabledWhen), row.op).not.toBe(
        McpInvocationContext.linkedCallersOnly,
      );
    }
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
    ["oni.plugins.list", "read"],
    ["oni.plugins.rescan", "write"],
    ["oni.sync.status", "read"],
    ["oni.sync.members", "read"],
    ["oni.sync.pendingApprovals", "read"],
    ["oni.sync.reconcile", "write"],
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

  it("oni.theme.read returns the restyling guide, which no other path gives an agent", () => {
    const row = CODE_MODE_OP_ROWS.find((entry) => entry.op === "oni.theme.read")!;
    expect(row.omitResult).toBeUndefined();
    expect(jsonKeysOf(row.docsResultSchema)).toContain("guide");
  });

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
});

describe("code mode op shims", () => {
  it("pass { signal } as call options, in the options or after them, never in the input", () => {
    const sent: Array<readonly [string, unknown, unknown]> = [];
    const call = (op: string, input: unknown, options: unknown) => sent.push([op, input, options]);
    const shim = (op: string) =>
      (
        new Function(`return ${CODE_MODE_OP_SHIMS[op]}`)() as (
          c: typeof call,
        ) => (...args: Array<unknown>) => unknown
      )(call);
    const signal = new AbortController().signal;
    shim("oni.exec.wait")("exec-1", { timeoutMs: 5_000, signal });
    shim("oni.exec.calls")("exec-1", { limit: 2 }, { signal });
    shim("oni.exec.status")("exec-1", { signal });
    shim("oni.exec.callResult")("exec-1", 3, { signal });
    expect(sent).toEqual([
      ["oni.exec.wait", { timeoutMs: 5_000, execId: "exec-1" }, { signal }],
      ["oni.exec.calls", { limit: 2, execId: "exec-1" }, { signal }],
      ["oni.exec.status", { execId: "exec-1" }, { signal }],
      ["oni.exec.callResult", { seq: 3, execId: "exec-1" }, { signal }],
    ]);
  });
});

describe("profile sync RCE boundary in Code Mode and built-in MCP toolkits", () => {
  it("exposes strictly {status, members, pendingApprovals, reconcile} under oni.sync.*", () => {
    const syncOps = CODE_MODE_OP_CATALOGUE.filter((entry) => entry.op.startsWith("oni.sync."));
    expect(syncOps.map((entry) => entry.op).toSorted()).toEqual([
      "oni.sync.members",
      "oni.sync.pendingApprovals",
      "oni.sync.reconcile",
      "oni.sync.status",
    ]);
    expect(syncOps.map((entry) => [entry.op, entry.access]).toSorted()).toEqual([
      ["oni.sync.members", "read"],
      ["oni.sync.pendingApprovals", "read"],
      ["oni.sync.reconcile", "write"],
      ["oni.sync.status", "read"],
    ]);
  });

  it("never exposes human-only approval, skill trust, membership, relay, or backup mutations to agents", () => {
    const forbiddenFragments = [
      "approve",
      "rejectapproval",
      "reject_approval",
      "trustskillorigin",
      "trust_skill_origin",
      "rollbackskill",
      "rollback_skill",
      "discardfutureentry",
      "discard_future_entry",
      "preparejoin",
      "prepare_join",
      "completejoin",
      "complete_join",
      "admit",
      "removemember",
      "remove_member",
      "leaveprofile",
      "leave_profile",
      "resolvedispute",
      "resolve_dispute",
      "startcleanepoch",
      "start_clean_epoch",
      "configurerelay",
      "configure_relay",
      "exportbackup",
      "export_backup",
      "importbackup",
      "import_backup",
      "setmachineoverride",
      "set_machine_override",
      "resettoshared",
      "reset_to_shared",
      "writeclientprefs",
      "write_client_prefs",
    ];
    const allOps = CODE_MODE_OP_CATALOGUE.map((entry) => entry.op);
    const allBuiltInTools = [
      ...Object.keys(CODE_MODE_BUILT_IN_TOOLS),
      ...Object.values(BUILT_IN_TOOLKITS).flatMap((entry) => Object.keys(entry.toolkit.tools)),
    ];

    for (const op of allOps) {
      const lower = op.toLowerCase();
      if (lower.includes("sync") || lower.includes("profile")) {
        expect(op.startsWith("oni.sync.")).toBe(true);
      }
      for (const forbidden of forbiddenFragments) {
        expect(lower, `Forbidden fragment "${forbidden}" found in op ${op}`).not.toContain(
          forbidden,
        );
      }
      expect(lower, `Forbidden join op ${op}`).not.toMatch(/\bsync\.join\b/);
      expect(lower, `Forbidden leave op ${op}`).not.toMatch(/\bsync\.leave\b/);
    }

    for (const toolName of allBuiltInTools) {
      const lower = toolName.toLowerCase();
      for (const forbidden of forbiddenFragments) {
        expect(
          lower,
          `Forbidden fragment "${forbidden}" found in MCP tool ${toolName}`,
        ).not.toContain(forbidden);
      }
      expect(lower, `Forbidden join tool ${toolName}`).not.toMatch(/\bsync_join\b/);
      expect(lower, `Forbidden leave tool ${toolName}`).not.toMatch(/\bsync_leave\b/);
    }
  });
});
