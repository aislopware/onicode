// Reference-model oracle for `directCallDisposition`: rows 1–9 restated per provider (tier 2 as
// `generic`, from Onicode's runtime mode alone), rule coverage from an explicit table instead of
// glob matching, and agy direct calls judged against today's `antigravityPermissionDisposition`.
import { describe, expect, it } from "@effect/vitest";
import type { CodeModeDisposition, RuntimeMode } from "@onicode/contracts";
import {
  acpClientExecuteDisposition,
  acpPermissionDisposition,
  type AcpRuntimePolicy,
} from "@onicode/provider-acp/server/clientPolicy";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import type * as EffectAcpSchema from "effect-acp/compat";
import fc from "fast-check";

import { antigravityPermissionDisposition } from "../provider/acp/AntigravityAcpSupport.ts";
import {
  type ClaudeRule,
  claudePathRuleMatches,
  directCallDisposition,
  type DirectCallDispositionInput,
  type DispositionOp,
  scriptDisposition,
} from "./directCallDisposition.ts";

const OPS = {
  onicodeRead: {
    op: "oni.threads.list",
    tool: "oni_thread_list",
    server: "onicode",
    access: "read",
    directOnly: false,
  },
  onicodeWrite: {
    op: "oni.threads.send",
    tool: "oni_thread_send",
    server: "onicode",
    access: "write",
    directOnly: false,
  },
  onicodePlanSafe: {
    op: "oni.threads.read",
    tool: "oni_thread_read",
    server: "onicode",
    access: "plan_safe",
    directOnly: false,
  },
  directOnly: {
    op: "oni.messages.sendToUser",
    tool: "send_to_user",
    server: "onicode",
    access: "write",
    directOnly: true,
  },
  fsRead: {
    op: "oni.fs.read",
    tool: "oni.fs.read",
    server: "onicode",
    access: "read",
    directOnly: false,
    directEquivalent: "Read",
  },
  fsWrite: {
    op: "oni.fs.write",
    tool: "oni.fs.write",
    server: "onicode",
    access: "write",
    directOnly: false,
    directEquivalent: "Edit",
  },
  browserRead: {
    op: "oni.browser.see",
    tool: "see",
    server: "browser",
    access: "read",
    directOnly: false,
  },
  browserWrite: {
    op: "oni.browser.act",
    tool: "act",
    server: "browser",
    access: "write",
    directOnly: false,
  },
  computerWrite: {
    op: "oni.computer.click",
    tool: "click",
    server: "computer",
    access: "write",
    directOnly: false,
  },
  toolSearch: {
    op: "tool_search",
    tool: "tool_search",
    server: "onicode",
    access: "read",
    directOnly: false,
  },
  upstreamRead: {
    op: "mcp.linear.list_issues",
    tool: "list_issues",
    server: "upstream",
    access: "read",
    directOnly: false,
    directEquivalent: "mcp__linear__list_issues",
  },
  upstreamWrite: {
    op: "mcp.linear.delete_issue",
    tool: "delete_issue",
    server: "upstream",
    access: "write",
    directOnly: false,
    directEquivalent: "mcp__linear__delete_issue",
  },
  fetchRead: {
    op: "oni.fetch.read",
    tool: "oni.fetch.read",
    server: "onicode",
    access: "read",
    directOnly: false,
  },
  fetchWrite: {
    op: "oni.fetch.write",
    tool: "oni.fetch.write",
    server: "onicode",
    access: "write",
    directOnly: false,
  },
} as const satisfies Record<string, DispositionOp>;
type OpKey = keyof typeof OPS;
const CODE_OPS: ReadonlyArray<OpKey> = [
  "onicodeRead",
  "onicodeWrite",
  "onicodePlanSafe",
  "directOnly",
  "fsRead",
  "fsWrite",
  "browserRead",
  "browserWrite",
  "computerWrite",
  "upstreamRead",
  "upstreamWrite",
  "fetchRead",
  "fetchWrite",
];
/** No literal origin, a loopback literal, a LAN host, a public host. */
const ORIGINS = [
  undefined,
  "http://localhost:3000",
  "http://192.168.1.20:8080",
  "https://example.com",
];
const AGY_DIRECT_OPS: ReadonlyArray<OpKey> = ["onicodeRead", "onicodeWrite", "toolSearch"];

/**
 * Which ops each rule reaches, for deny and for ask, written out instead of derived; `allow` is
 * the upstream ops an allow rule lets run (only the user's own server rules count), and `origins`
 * limits a domain rule to the fetch rows of those origins.
 */
const RULE_POOL: Record<
  string,
  {
    readonly deny: ReadonlyArray<OpKey>;
    readonly ask: ReadonlyArray<OpKey>;
    readonly allow?: ReadonlyArray<OpKey>;
    readonly origins?: ReadonlyArray<string>;
  }
> = (() => {
  // Anything matching `mcp__onicode__run_code` reaches every op but the bare stand-ins.
  const mcpNamed: ReadonlyArray<OpKey> = [
    "onicodeRead",
    "onicodeWrite",
    "onicodePlanSafe",
    "directOnly",
    "toolSearch",
    "browserRead",
    "browserWrite",
    "computerWrite",
    "upstreamRead",
    "upstreamWrite",
    "fetchRead",
    "fetchWrite",
  ];
  const every = Object.keys(OPS) as ReadonlyArray<OpKey>;
  const linear: ReadonlyArray<OpKey> = ["upstreamRead", "upstreamWrite"];
  // Canon 42: oni.fetch stands in for WebFetch and curl.
  const fetches: ReadonlyArray<OpKey> = ["fetchRead", "fetchWrite"];
  return {
    "mcp__onicode__*": { deny: mcpNamed, ask: mcpNamed },
    mcp__onicode: { deny: mcpNamed, ask: mcpNamed },
    mcp__onicode__run_code: { deny: every, ask: every },
    mcp__onicode__oni_thread_send: { deny: ["onicodeWrite"], ask: ["onicodeWrite"] },
    mcp__linear__delete_issue: {
      deny: ["upstreamWrite"],
      ask: ["upstreamWrite"],
      allow: ["upstreamWrite"],
    },
    "mcp__linear__*": { deny: linear, ask: linear, allow: linear },
    mcp__linear: { deny: linear, ask: linear, allow: linear },
    "mcp__browser__*": {
      deny: ["browserRead", "browserWrite"],
      ask: ["browserRead", "browserWrite"],
    },
    Edit: { deny: ["fsWrite"], ask: ["fsWrite"] },
    Write: { deny: ["fsWrite"], ask: ["fsWrite"] },
    "Edit(//x/**)": { deny: [], ask: ["fsWrite"] },
    "Edit(src/**)": { deny: [], ask: ["fsWrite"] },
    Read: { deny: ["fsRead"], ask: ["fsRead"] },
    "Read(.env)": { deny: [], ask: ["fsRead"] },
    Bash: { deny: fetches, ask: fetches },
    "Bash(curl:*)": { deny: [], ask: [] },
    WebFetch: { deny: fetches, ask: fetches },
    "WebFetch(domain:example.com)": {
      deny: fetches,
      ask: fetches,
      origins: ["https://example.com"],
    },
  };
})();
const RULE_NAMES = Object.keys(RULE_POOL);

const CLAUDE_MODES = ["default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"];
const AGY_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const APPROVAL_POLICIES = [undefined, "never", "on-request"] as const;
const SANDBOXES = [undefined, { type: "readOnly" }, { type: "workspaceWrite", writableRoots: [] }];

interface DrawnRule {
  readonly behavior: ClaudeRule["behavior"];
  readonly name: string;
  readonly notInEffect: boolean;
  /** A session rule never allows an upstream op. */
  readonly session: boolean;
}

/** Drawn from primitive leaves only, so constructed histories shrink; `view` reads it. */
interface History {
  readonly provider: "claude" | "antigravity" | "generic";
  readonly caller: "direct" | "code";
  readonly codeOp: OpKey;
  readonly directOp: OpKey;
  readonly claudeMode: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: "default" | "plan";
  readonly approvalPolicy: (typeof APPROVAL_POLICIES)[number];
  readonly sandbox: number;
  readonly writesEnabled: boolean;
  readonly unreadable: boolean;
  readonly rules: ReadonlyArray<DrawnRule>;
  /** The thread allowed `linear` (canon 45). */
  readonly serverAllow: boolean;
  /** Claude: only managed rules hold, so the thread's allows do not. */
  readonly managedOnly: boolean;
  /** agy in Auto, but its session stayed in `default` (no native Auto). */
  readonly agyDegraded: boolean;
  /** `oni.fetch.*` only: an index into `ORIGINS`. */
  readonly origin: number;
}

interface View extends History {
  readonly op: OpKey;
  readonly claudeRules: "unreadable" | ReadonlyArray<DrawnRule>;
}

/** Claude's CLI and tier-2 providers decide their own direct calls: only agy has direct histories. */
const view = (history: History): View => {
  const caller = history.provider === "antigravity" ? history.caller : "code";
  return {
    ...history,
    caller,
    op: caller === "direct" ? history.directOp : history.codeOp,
    claudeRules: history.unreadable ? "unreadable" : history.rules,
  };
};

interface Plan {
  readonly history: View;
  readonly input: DirectCallDispositionInput;
  readonly request: EffectAcpSchema.RequestPermissionRequest;
  readonly acpPolicy: AcpRuntimePolicy;
}

const historyArb: fc.Arbitrary<History> = fc.record({
  provider: fc.constantFrom("claude" as const, "antigravity" as const, "generic" as const),
  caller: fc.constantFrom("direct" as const, "code" as const),
  codeOp: fc.constantFrom(...CODE_OPS),
  directOp: fc.constantFrom(...AGY_DIRECT_OPS),
  claudeMode: fc.constantFrom(...CLAUDE_MODES),
  runtimeMode: fc.constantFrom(...AGY_MODES),
  interactionMode: fc.constantFrom("default" as const, "plan" as const),
  approvalPolicy: fc.constantFrom(...APPROVAL_POLICIES),
  sandbox: fc.integer({ min: 0, max: SANDBOXES.length - 1 }),
  writesEnabled: fc.boolean(),
  unreadable: fc.boolean(),
  origin: fc.integer({ min: 0, max: ORIGINS.length - 1 }),
  rules: fc.array(
    fc.record({
      behavior: fc.constantFrom("allow" as const, "deny" as const, "ask" as const),
      name: fc.constantFrom(...RULE_NAMES),
      notInEffect: fc.boolean(),
      session: fc.boolean(),
    }),
    { maxLength: 3 },
  ),
  serverAllow: fc.boolean(),
  managedOnly: fc.boolean(),
  agyDegraded: fc.boolean(),
});

const permissionRequest = (tool: string): EffectAcpSchema.RequestPermissionRequest => ({
  sessionId: "session-1",
  toolCall: { toolCallId: "call-1", title: `Run mcp_onicode_${tool}`, rawInput: {} },
  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
});

const isFetch = (op: OpKey) => op === "fetchRead" || op === "fetchWrite";
const LOOPBACK_ORIGINS = new Set(["http://localhost:3000"]);

const resolve = (drawn: History): Plan => {
  const history = view(drawn);
  const op = OPS[history.op];
  const sandboxPolicy = SANDBOXES[history.sandbox];
  const acpPolicy: AcpRuntimePolicy = {
    runtimeMode: history.runtimeMode,
    cwd: "/workspace",
    ...(history.approvalPolicy === undefined ? {} : { approvalPolicy: history.approvalPolicy }),
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
  };
  const request = permissionRequest(op.tool);
  const agy = history.provider === "antigravity";
  const generic = history.provider === "generic";
  const rules: DirectCallDispositionInput["rules"] =
    agy || generic
      ? "none"
      : history.claudeRules === "unreadable"
        ? "unreadable"
        : history.claudeRules.map((rule) => ({
            behavior: rule.behavior,
            rule: rule.name,
            ...(rule.notInEffect ? { notInEffect: true } : {}),
            ...(rule.session ? { source: "session" } : {}),
          }));
  return {
    history,
    request,
    acpPolicy,
    input: {
      caller: history.caller,
      provider: history.provider,
      policy: {
        runtimeMode: history.runtimeMode,
        interactionMode: history.interactionMode,
        approvalPolicy: history.approvalPolicy,
        sandboxPolicy,
      },
      liveMode: generic
        ? history.runtimeMode
        : agy
          ? history.runtimeMode === "auto" && history.agyDegraded
            ? "default"
            : history.runtimeMode
          : history.claudeMode,
      rules,
      serverAllows: history.serverAllow ? ["linear"] : [],
      managedOnly: history.provider === "claude" && history.managedOnly,
      writesEnabled: history.writesEnabled,
      op,
      ...(isFetch(history.op) && ORIGINS[history.origin] !== undefined
        ? { origin: ORIGINS[history.origin] }
        : {}),
      ...(agy
        ? {
            acpBase:
              history.caller === "direct"
                ? acpPermissionDisposition(acpPolicy, request)
                : acpClientExecuteDisposition(acpPolicy),
          }
        : {}),
    },
  };
};

interface Expected {
  readonly disposition: CodeModeDisposition;
  readonly row: string;
}

const reference = (plan: Plan): Expected => {
  const { history, input } = plan;
  const op = OPS[history.op];
  const never = history.approvalPolicy === "never";
  const askOrDeny: CodeModeDisposition = never ? "deny" : "ask";
  const code = history.caller === "code";
  const write = op.access === "write";
  const readOnlySandbox = SANDBOXES[history.sandbox]?.type === "readOnly";
  const at = (row: string, disposition: CodeModeDisposition): Expected => ({ disposition, row });

  if (code && op.directOnly) return at("direct-only", "deny");
  if (code && write && !history.writesEnabled) return at("read-only-step", "deny");
  if (history.provider === "generic") {
    const origin = ORIGINS[history.origin];
    const leavesLoopback =
      history.op === "fetchWrite" ||
      (history.op === "fetchRead" && (origin === undefined || !LOOPBACK_ORIGINS.has(origin)));
    if (!write && !leavesLoopback) return at("generic-read", "allow");
    if (history.interactionMode === "plan" || readOnlySandbox) {
      return at("generic-read-only", "deny");
    }
    if (history.runtimeMode === "full-access" || history.runtimeMode === "auto") {
      return at("generic-auto", "allow");
    }
    if (history.op === "upstreamWrite" && history.serverAllow) {
      return at("generic-server-allow", "allow");
    }
    if (history.op === "fsWrite" && history.runtimeMode === "auto-accept-edits") {
      return at("generic-accept-edits", "allow");
    }
    return at("generic-ask", askOrDeny);
  }
  if (history.provider === "claude") {
    if (history.claudeRules === "unreadable") return at("rules-unreadable", askOrDeny);
    const live = history.claudeRules.filter((rule) => !rule.notInEffect);
    const covers = (behavior: "deny" | "ask") =>
      live.some(
        (rule) =>
          rule.behavior === behavior &&
          RULE_POOL[rule.name]![behavior].includes(history.op) &&
          (RULE_POOL[rule.name]!.origins?.includes(ORIGINS[history.origin] ?? "") ?? true),
      );
    if (covers("deny")) return at("rule-deny", "deny");
    if (covers("ask")) return at("rule-ask", askOrDeny);
  }
  if (code && op.server === "upstream") {
    const readOnly = readOnlySandbox || history.interactionMode === "plan";
    if (history.provider === "claude") {
      if (write && readOnly) return at("upstream-read-only-write", askOrDeny);
      if (history.claudeMode === "bypassPermissions") return at("upstream-claude-bypass", "allow");
      const live = history.claudeRules === "unreadable" ? [] : history.claudeRules;
      const allowed =
        (history.serverAllow && !history.managedOnly) ||
        live.some(
          (rule) =>
            rule.behavior === "allow" &&
            !rule.notInEffect &&
            !rule.session &&
            (RULE_POOL[rule.name]!.allow ?? []).includes(history.op),
        );
      if (allowed) return at("upstream-claude-allow", "allow");
      if (history.claudeMode === "dontAsk" || never) return at("upstream-claude-deny", "deny");
      return at("upstream-claude-ask", "ask");
    }
    if (readOnly) return at("upstream-agy-read-only", askOrDeny);
    const base = input.acpBase ?? "ask";
    if (base === "deny") return at("upstream-agy-base-deny", "deny");
    if (history.serverAllow) return at("upstream-agy-server-allow", "allow");
    if (history.runtimeMode === "auto") return at("upstream-agy-auto-ask", "ask");
    return at("upstream-agy-base", base);
  }
  if (code && write && history.interactionMode === "plan") return at("plan-write", askOrDeny);
  if (code && history.op === "fsWrite") {
    if (history.provider === "claude") {
      const own: Record<string, CodeModeDisposition> = {
        acceptEdits: "allow",
        auto: "allow",
        bypassPermissions: "allow",
        dontAsk: "deny",
      };
      return at("edit-stand-in", own[history.claudeMode] ?? askOrDeny);
    }
    if (input.acpBase === "deny") return at("edit-stand-in", "deny");
    const autoEdits =
      history.runtimeMode !== "approval-required" &&
      !(history.runtimeMode === "auto" && history.agyDegraded);
    const quiet = history.approvalPolicy === undefined || never;
    if (autoEdits && quiet) return at("edit-stand-in", "allow");
    if (history.runtimeMode === "auto") return at("edit-stand-in", "ask");
    return at("edit-stand-in", input.acpBase ?? "ask");
  }
  const origin = ORIGINS[history.origin];
  // A write asks wherever it goes, loopback included, as the provider's own curl would.
  const offLoopback = origin === undefined || !LOOPBACK_ORIGINS.has(origin);
  if (code && isFetch(history.op) && (history.op === "fetchWrite" || offLoopback)) {
    if (history.provider === "claude") {
      if (history.claudeMode === "bypassPermissions") return at("fetch-off-loopback", "allow");
      return at("fetch-off-loopback", history.claudeMode === "dontAsk" || never ? "deny" : "ask");
    }
    if (input.acpBase === "deny") return at("fetch-off-loopback", "deny");
    const quiet = history.approvalPolicy === undefined || never;
    if (history.runtimeMode === "full-access" && quiet && !readOnlySandbox) {
      return at("fetch-off-loopback", "allow");
    }
    return at("fetch-off-loopback", askOrDeny);
  }
  if (history.provider === "claude") {
    if (!write) return at("claude-read", "allow");
    if (readOnlySandbox) return at("claude-read-only-sandbox", askOrDeny);
    return at("claude-pre-allowed", "allow");
  }
  const readOnly = readOnlySandbox || (code && history.interactionMode === "plan");
  if (readOnly && !write) return at("agy-read-only-read", "allow");
  const base = input.acpBase ?? "ask";
  if (base === "deny") return at("agy-base-deny", "deny");
  const autoMode = history.runtimeMode === "auto" || history.runtimeMode === "auto-accept-edits";
  const quiet = history.approvalPolicy === undefined || never;
  const ownServer = op.server === "onicode" || code;
  if (autoMode && quiet && ownServer) return at("agy-auto-allow", "allow");
  if (history.runtimeMode === "auto") return at("agy-auto-ask", "ask");
  return at("agy-base", base);
};

const STATES = [
  "direct-only",
  "read-only-step",
  "rules-unreadable",
  "rule-deny",
  "rule-ask",
  "plan-write",
  "edit-stand-in",
  "fetch-off-loopback",
  "claude-read",
  "claude-read-only-sandbox",
  "claude-pre-allowed",
  "agy-read-only-read",
  "agy-base-deny",
  "agy-auto-allow",
  "agy-auto-ask",
  "agy-base",
  "agy-direct",
  "upstream-read-only-write",
  "upstream-claude-bypass",
  "upstream-claude-allow",
  "upstream-claude-deny",
  "upstream-claude-ask",
  "upstream-agy-read-only",
  "upstream-agy-base-deny",
  "upstream-agy-server-allow",
  "upstream-agy-auto-ask",
  "upstream-agy-base",
  "generic-read",
  "generic-read-only",
  "generic-auto",
  "generic-server-allow",
  "generic-accept-edits",
  "generic-ask",
] as const;

const constructed = (
  name: string,
  enters: ReadonlyArray<(typeof STATES)[number]>,
  patch: Partial<History>,
) => ({
  name,
  enters,
  build: (base: History): History => ({
    ...base,
    rules: [],
    unreadable: false,
    serverAllow: false,
    managedOnly: false,
    agyDegraded: false,
    interactionMode: "default",
    approvalPolicy: undefined,
    sandbox: 0,
    ...patch,
  }),
});

oracleProperty({
  id: "code-mode.direct-call-disposition",
  owns: [
    "src/codeMode/directCallDisposition.ts#directCallDisposition",
    "src/codeMode/directCallDisposition.ts#claudeRuleMatches",
  ],
  law: {
    statement:
      "For every provider, caller, live mode, interaction mode, approval policy, sandbox, writes flag, rule table and op, directCallDisposition returns the first matching row of spec-core §3.4, and an agy direct call to an Onicode tool gets exactly what antigravityPermissionDisposition gives today.",
    authority: "spec-core §3.4 and AntigravityAcpSupport.ts antigravityPermissionDisposition",
    limits: "Rule coverage uses a fixed pool of rule strings, and origins a fixed pool of four.",
  },
  histories: {
    arbitrary: historyArb,
    runs: 400,
    fixedSeeds: [42, 2026],
    bases: 2,
    states: [...STATES],
    constructed: [
      constructed("code direct-only op", ["direct-only"], {
        provider: "claude",
        caller: "code",
        codeOp: "directOnly",
      }),
      constructed("write in a read-only step", ["read-only-step"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "onicodeWrite",
        writesEnabled: false,
      }),
      constructed("unreadable rules", ["rules-unreadable"], {
        provider: "claude",
        caller: "code",
        codeOp: "onicodeRead",
        unreadable: true,
      }),
      constructed("rule deny and ask", ["rule-deny"], {
        provider: "claude",
        caller: "code",
        codeOp: "onicodeWrite",
        writesEnabled: true,
        rules: [
          {
            behavior: "deny",
            name: "mcp__onicode__oni_thread_send",
            notInEffect: false,
            session: false,
          },
        ],
      }),
      constructed("rule ask", ["rule-ask"], {
        provider: "claude",
        caller: "code",
        codeOp: "fsWrite",
        writesEnabled: true,
        rules: [{ behavior: "ask", name: "Edit(src/**)", notInEffect: false, session: false }],
      }),
      constructed("plan write", ["plan-write"], {
        provider: "claude",
        caller: "code",
        codeOp: "onicodeWrite",
        writesEnabled: true,
        interactionMode: "plan",
      }),
      constructed("Edit stand-in on agy whose Auto degraded asks", ["edit-stand-in"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "fsWrite",
        writesEnabled: true,
        runtimeMode: "auto",
        agyDegraded: true,
      }),
      constructed("Edit stand-in on agy", ["edit-stand-in"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "fsWrite",
        writesEnabled: true,
        runtimeMode: "auto",
      }),
      constructed("a WebFetch domain deny on the fetch's origin", ["rule-deny"], {
        provider: "claude",
        caller: "code",
        codeOp: "fetchRead",
        claudeMode: "bypassPermissions",
        origin: 3,
        rules: [
          {
            behavior: "deny",
            name: "WebFetch(domain:example.com)",
            notInEffect: false,
            session: false,
          },
        ],
      }),
      constructed("remote fetch in Claude default", ["fetch-off-loopback"], {
        provider: "claude",
        caller: "code",
        codeOp: "fetchRead",
        claudeMode: "default",
        origin: 3,
      }),
      constructed("loopback fetch follows the Onicode read row", ["claude-read"], {
        provider: "claude",
        caller: "code",
        codeOp: "fetchRead",
        claudeMode: "default",
        origin: 1,
      }),
      constructed("loopback write asks like a direct curl", ["fetch-off-loopback"], {
        provider: "claude",
        caller: "code",
        codeOp: "fetchWrite",
        claudeMode: "default",
        writesEnabled: true,
        origin: 1,
      }),
      constructed("Claude read and pre-allowed write", ["claude-read"], {
        provider: "claude",
        caller: "code",
        codeOp: "browserRead",
      }),
      constructed("Claude write in a read-only sandbox", ["claude-read-only-sandbox"], {
        provider: "claude",
        caller: "code",
        codeOp: "computerWrite",
        writesEnabled: true,
        sandbox: 1,
      }),
      constructed("Claude pre-allowed write", ["claude-pre-allowed"], {
        provider: "claude",
        caller: "code",
        codeOp: "browserWrite",
        writesEnabled: true,
      }),
      constructed("agy plan read", ["agy-read-only-read"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "browserRead",
        interactionMode: "plan",
        runtimeMode: "approval-required",
      }),
      constructed("agy base deny", ["agy-base-deny", "agy-direct"], {
        provider: "antigravity",
        caller: "direct",
        directOp: "onicodeWrite",
        runtimeMode: "approval-required",
        approvalPolicy: "never",
      }),
      constructed("agy auto browser write", ["agy-auto-allow"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "browserWrite",
        writesEnabled: true,
        runtimeMode: "auto-accept-edits",
      }),
      constructed("agy auto with a policy asks", ["agy-auto-ask", "agy-direct"], {
        provider: "antigravity",
        caller: "direct",
        directOp: "onicodeWrite",
        runtimeMode: "auto",
        approvalPolicy: "on-request",
      }),
      constructed("agy approval-required read", ["agy-base"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "onicodeRead",
        runtimeMode: "approval-required",
        approvalPolicy: "on-request",
      }),
      constructed("upstream write in plan on Claude", ["upstream-read-only-write"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        claudeMode: "bypassPermissions",
        interactionMode: "plan",
      }),
      constructed("upstream read under bypass", ["upstream-claude-bypass"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamRead",
        claudeMode: "bypassPermissions",
      }),
      constructed("upstream write under the user's server allow", ["upstream-claude-allow"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        claudeMode: "default",
        rules: [{ behavior: "allow", name: "mcp__linear__*", notInEffect: false, session: false }],
      }),
      constructed("upstream read under the thread's allow", ["upstream-claude-allow"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamRead",
        claudeMode: "default",
        serverAllow: true,
      }),
      constructed("upstream read under dontAsk", ["upstream-claude-deny"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamRead",
        claudeMode: "dontAsk",
      }),
      constructed("upstream read asks under a session allow", ["upstream-claude-ask"], {
        provider: "claude",
        caller: "code",
        codeOp: "upstreamRead",
        claudeMode: "acceptEdits",
        rules: [{ behavior: "allow", name: "mcp__linear__*", notInEffect: false, session: true }],
      }),
      constructed("agy upstream read in plan", ["upstream-agy-read-only"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "upstreamRead",
        runtimeMode: "full-access",
        interactionMode: "plan",
        serverAllow: true,
      }),
      constructed("agy upstream write under never", ["upstream-agy-base-deny"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        runtimeMode: "approval-required",
        approvalPolicy: "never",
        serverAllow: true,
      }),
      constructed("agy upstream write a server allow covers", ["upstream-agy-server-allow"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        runtimeMode: "approval-required",
        serverAllow: true,
      }),
      constructed("agy upstream read in auto", ["upstream-agy-auto-ask"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "upstreamRead",
        runtimeMode: "auto",
      }),
      constructed("agy upstream write under Full access", ["upstream-agy-base"], {
        provider: "antigravity",
        caller: "code",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        runtimeMode: "full-access",
      }),
      constructed("tier-2 upstream read in plan", ["generic-read"], {
        provider: "generic",
        codeOp: "upstreamRead",
        runtimeMode: "approval-required",
        interactionMode: "plan",
      }),
      constructed("tier-2 write in plan under Full access", ["generic-read-only"], {
        provider: "generic",
        codeOp: "onicodeWrite",
        writesEnabled: true,
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      constructed("tier-2 remote fetch in a read-only sandbox", ["generic-read-only"], {
        provider: "generic",
        codeOp: "fetchRead",
        runtimeMode: "auto",
        sandbox: 1,
        origin: 3,
      }),
      constructed("tier-2 browser write in Auto", ["generic-auto"], {
        provider: "generic",
        codeOp: "browserWrite",
        writesEnabled: true,
        runtimeMode: "auto",
        approvalPolicy: "on-request",
      }),
      constructed("tier-2 upstream write the thread allowed", ["generic-server-allow"], {
        provider: "generic",
        codeOp: "upstreamWrite",
        writesEnabled: true,
        runtimeMode: "approval-required",
        serverAllow: true,
      }),
      constructed("tier-2 file write under accept-edits", ["generic-accept-edits"], {
        provider: "generic",
        codeOp: "fsWrite",
        writesEnabled: true,
        runtimeMode: "auto-accept-edits",
      }),
      constructed("tier-2 write under approval-required", ["generic-ask"], {
        provider: "generic",
        codeOp: "onicodeWrite",
        writesEnabled: true,
        runtimeMode: "approval-required",
      }),
      constructed("tier-2 loopback write under never", ["generic-ask"], {
        provider: "generic",
        codeOp: "fetchWrite",
        writesEnabled: true,
        runtimeMode: "auto-accept-edits",
        approvalPolicy: "never",
        origin: 1,
      }),
    ],
  },
  resolve,
  model: reference,
  reached: (plan, _trace, expected) =>
    plan.history.provider === "antigravity" && plan.history.caller === "direct"
      ? [expected.row, "agy-direct"]
      : [expected.row],
  driver: (plan, observe) => {
    observe("disposition", directCallDisposition(plan.input));
    if (plan.history.provider === "antigravity" && plan.history.caller === "direct") {
      observe("today", antigravityPermissionDisposition(plan.acpPolicy, plan.request));
    }
  },
  check: (plan, observations, expected) => {
    const value = (checkpoint: string) =>
      observations.find((observation) => observation.checkpoint === checkpoint)?.value;
    return (
      differs("disposition", expected.row, value("disposition"), expected.disposition) ??
      (plan.history.caller === "direct"
        ? differs("today", "agy-direct-parity", value("disposition"), value("today"))
        : undefined) ??
      pass
    );
  },
  calibrations: [
    {
      name: "rejects-an-allowed-plan-write",
      law: "plan-write",
      history: { constructed: "plan write" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "disposition"
            ? { ...observation, value: "allow" }
            : observation,
        ),
    },
    {
      name: "rejects-an-upstream-read-allowed-on-a-session-rule",
      law: "upstream-claude-ask",
      history: { constructed: "upstream read asks under a session allow" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "disposition"
            ? { ...observation, value: "allow" }
            : observation,
        ),
    },
    {
      name: "rejects-an-unasked-remote-fetch",
      law: "fetch-off-loopback",
      history: { constructed: "remote fetch in Claude default" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "disposition"
            ? { ...observation, value: "allow" }
            : observation,
        ),
    },
    {
      name: "rejects-an-unasked-tier-2-write",
      law: "generic-ask",
      history: { constructed: "tier-2 write under approval-required" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "disposition"
            ? { ...observation, value: "allow" }
            : observation,
        ),
    },
    {
      name: "rejects-agy-direct-drift",
      law: "agy-direct-parity",
      history: { constructed: "agy auto with a policy asks" },
      corrupt: (trace) =>
        trace.map((observation) =>
          observation.checkpoint === "today" ? { ...observation, value: "allow" } : observation,
        ),
    },
  ],
});

const claudeEdit = (
  liveMode: string,
  rules: ReadonlyArray<ClaudeRule>,
  approvalPolicy?: string,
): CodeModeDisposition =>
  directCallDisposition({
    caller: "code",
    provider: "claude",
    policy: { runtimeMode: "approval-required", interactionMode: "default", approvalPolicy },
    liveMode,
    rules,
    writesEnabled: true,
    op: OPS.fsWrite,
  });

const agyCode = (
  runtimeMode: RuntimeMode,
  op: DispositionOp,
  liveMode: string = runtimeMode,
): CodeModeDisposition => {
  const policy = { runtimeMode, cwd: "/workspace" };
  return directCallDisposition({
    caller: "code",
    provider: "antigravity",
    policy: { runtimeMode, interactionMode: "default" },
    liveMode,
    rules: "none",
    writesEnabled: true,
    op,
    acpBase: acpClientExecuteDisposition(policy),
  });
};

const fetchCall = (input: {
  readonly provider: "claude" | "antigravity";
  readonly mode: string;
  readonly op: DispositionOp;
  readonly origin?: string;
  readonly interactionMode?: "default" | "plan";
  readonly approvalPolicy?: "never" | "on-request";
  readonly readOnly?: boolean;
}): CodeModeDisposition => {
  const agy = input.provider === "antigravity";
  const runtimeMode = (agy ? input.mode : "approval-required") as RuntimeMode;
  const acpPolicy: AcpRuntimePolicy = {
    runtimeMode,
    cwd: "/workspace",
    ...(input.approvalPolicy === undefined ? {} : { approvalPolicy: input.approvalPolicy }),
    ...(input.readOnly === true ? { sandboxPolicy: { type: "readOnly" } } : {}),
  };
  return directCallDisposition({
    caller: "code",
    provider: input.provider,
    policy: {
      runtimeMode,
      interactionMode: input.interactionMode ?? "default",
      approvalPolicy: input.approvalPolicy,
      ...(input.readOnly === true ? { sandboxPolicy: { type: "readOnly" } } : {}),
    },
    liveMode: input.mode,
    rules: agy ? "none" : [{ behavior: "allow", rule: "mcp__onicode__*" }],
    writesEnabled: true,
    op: input.op,
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(agy ? { acpBase: acpClientExecuteDisposition(acpPolicy) } : {}),
  });
};

describe("oni.fetch rows (canon 42)", () => {
  const remote = [undefined, "http://192.168.1.20", "http://100.64.0.7", "https://example.com"];

  it.each(["default", "plan", "acceptEdits", "auto"])(
    "a non-loopback read or write asks under Claude %s",
    (mode) => {
      for (const origin of remote) {
        for (const op of [OPS.fetchRead, OPS.fetchWrite]) {
          const interactionMode = mode === "plan" ? "plan" : "default";
          expect(
            fetchCall({
              provider: "claude",
              mode,
              op,
              ...(origin === undefined ? {} : { origin }),
              interactionMode,
            }),
          ).toBe("ask");
        }
      }
    },
  );

  it.each([
    ["approval-required", false],
    ["auto", false],
    ["auto-accept-edits", false],
    ["auto", true],
  ] as const)("a non-loopback read or write asks under agy %s (read-only %s)", (mode, readOnly) => {
    for (const origin of remote) {
      for (const op of [OPS.fetchRead, OPS.fetchWrite]) {
        expect(
          fetchCall({
            provider: "antigravity",
            mode,
            op,
            ...(origin === undefined ? {} : { origin }),
            readOnly,
          }),
        ).toBe(readOnly ? "deny" : "ask");
      }
    }
    expect(
      fetchCall({ provider: "antigravity", mode, op: OPS.fetchRead, interactionMode: "plan" }),
    ).toBe("ask");
  });

  it("bypass and Full access allow; never and dontAsk deny", () => {
    const op = OPS.fetchWrite;
    const origin = "https://example.com";
    expect(fetchCall({ provider: "claude", mode: "bypassPermissions", op, origin })).toBe("allow");
    expect(fetchCall({ provider: "antigravity", mode: "full-access", op, origin })).toBe("allow");
    expect(fetchCall({ provider: "claude", mode: "dontAsk", op, origin })).toBe("deny");
    expect(
      fetchCall({ provider: "claude", mode: "default", op, origin, approvalPolicy: "never" }),
    ).toBe("deny");
    expect(
      fetchCall({ provider: "antigravity", mode: "auto", op, origin, approvalPolicy: "never" }),
    ).toBe("deny");
    // agy's own curl asks under an approval policy and is refused in a read-only sandbox.
    for (const read of [OPS.fetchRead, op]) {
      expect(
        fetchCall({
          provider: "antigravity",
          mode: "full-access",
          op: read,
          origin,
          approvalPolicy: "on-request",
        }),
      ).toBe("ask");
      expect(
        fetchCall({
          provider: "antigravity",
          mode: "full-access",
          op: read,
          origin,
          readOnly: true,
        }),
      ).toBe("deny");
    }
  });

  it("a loopback-literal read follows the Onicode read rows; a write asks like curl", () => {
    const origin = "http://localhost:5173";
    expect(fetchCall({ provider: "claude", mode: "default", op: OPS.fetchRead, origin })).toBe(
      "allow",
    );
    expect(
      fetchCall({ provider: "antigravity", mode: "approval-required", op: OPS.fetchRead, origin }),
    ).toBe(agyCode("approval-required", OPS.onicodeRead));
    // Coordinator decision: POST, PUT, PATCH and DELETE to loopback ask in Claude default, as a
    // direct `curl -X DELETE localhost:…` through Bash does; bypass still allows.
    expect(fetchCall({ provider: "claude", mode: "default", op: OPS.fetchWrite, origin })).toBe(
      "ask",
    );
    expect(
      fetchCall({ provider: "claude", mode: "bypassPermissions", op: OPS.fetchWrite, origin }),
    ).toBe("allow");
    expect(
      fetchCall({ provider: "antigravity", mode: "approval-required", op: OPS.fetchWrite, origin }),
    ).toBe("ask");
    expect(
      fetchCall({ provider: "antigravity", mode: "full-access", op: OPS.fetchWrite, origin }),
    ).toBe("allow");
    expect(
      fetchCall({
        provider: "claude",
        mode: "default",
        op: OPS.fetchWrite,
        origin,
        interactionMode: "plan",
      }),
    ).toBe("ask");
  });
});

describe("directCallDisposition canon rows", () => {
  const onicodeAllow: ClaudeRule = { behavior: "allow", rule: "mcp__onicode__*" };

  it.each([
    ["default", "ask"],
    ["acceptEdits", "allow"],
    ["auto", "allow"],
    ["bypassPermissions", "allow"],
    ["dontAsk", "deny"],
  ] as const)("canon 42: an Edit stand-in under Claude %s gives %s", (mode, expected) => {
    expect(claudeEdit(mode, [onicodeAllow])).toBe(expected);
  });

  it("canon 42: an Edit stand-in under never denies", () => {
    expect(claudeEdit("default", [onicodeAllow], "never")).toBe("deny");
  });

  it.each([
    ["auto-accept-edits", "allow"],
    ["auto", "allow"],
    ["full-access", "allow"],
  ] as const)("canon 42: an Edit stand-in under agy %s gives %s", (mode, expected) => {
    expect(agyCode(mode, OPS.fsWrite)).toBe(expected);
  });

  it("canon 42: agy Auto degraded to default asks for an Edit stand-in, as for its own edit", () => {
    expect(agyCode("auto", OPS.fsWrite, "default")).toBe("ask");
    const ownEdit = antigravityPermissionDisposition(
      { runtimeMode: "auto", cwd: "/workspace" },
      {
        sessionId: "session-1",
        toolCall: { toolCallId: "call-1", title: "Edit a.ts", kind: "edit", rawInput: {} },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    );
    expect(ownEdit).toBe("ask");
    // Onicode's own write is the same either way: agy asks, and Onicode allows its own server.
    expect(agyCode("auto", OPS.onicodeWrite, "default")).toBe("allow");
  });

  it("canon 42: agy approval-required gives acpBase for an Edit stand-in", () => {
    const base = acpClientExecuteDisposition({
      runtimeMode: "approval-required",
      cwd: "/workspace",
    });
    expect(agyCode("approval-required", OPS.fsWrite)).toBe(base);
  });

  it.each([
    [{ behavior: "deny", rule: "Edit" }, "deny"],
    [{ behavior: "deny", rule: "Edit(//x/**)" }, "allow"],
    [{ behavior: "ask", rule: "Edit(src/**)" }, "ask"],
    [{ behavior: "deny", rule: "mcp__onicode__*" }, "allow"],
  ] as const)("canon 42: rule %o on an Edit stand-in in acceptEdits gives %s", (rule, expected) => {
    expect(claudeEdit("acceptEdits", [onicodeAllow, rule])).toBe(expected);
  });

  it.each(["auto", "auto-accept-edits"] as const)(
    "canon 45: agy browser and computer ops allow under %s like Onicode ops",
    (mode) => {
      for (const op of [OPS.browserRead, OPS.browserWrite, OPS.computerWrite, OPS.onicodeWrite]) {
        expect(agyCode(mode, op)).toBe("allow");
      }
    },
  );

  it("canon 45: agy browser and computer ops ask under approval-required", () => {
    expect(agyCode("approval-required", OPS.browserWrite)).toBe("ask");
    expect(agyCode("approval-required", OPS.computerWrite)).toBe("ask");
  });

  it("Full access direct write allows, a read-only sandbox denies, on-request asks", () => {
    const direct = (policy: AcpRuntimePolicy) =>
      directCallDisposition({
        caller: "direct",
        provider: "antigravity",
        policy,
        liveMode: policy.runtimeMode,
        rules: "none",
        writesEnabled: false,
        op: OPS.onicodeWrite,
        acpBase: acpPermissionDisposition(policy, permissionRequest("oni_thread_send")),
      });
    expect(direct({ runtimeMode: "full-access", cwd: "/workspace" })).toBe("allow");
    expect(
      direct({
        runtimeMode: "full-access",
        cwd: "/workspace",
        sandboxPolicy: { type: "readOnly" },
      }),
    ).toBe("deny");
    expect(
      direct({ runtimeMode: "approval-required", cwd: "/workspace", approvalPolicy: "on-request" }),
    ).toBe("ask");
  });

  it("canon 45: a thread allow covers its server by exact name, and only that server", () => {
    const upstream = (server: string, serverAllows: ReadonlyArray<string>) =>
      directCallDisposition({
        caller: "code",
        provider: "claude",
        policy: { runtimeMode: "approval-required", interactionMode: "default" },
        liveMode: "default",
        rules: "none",
        serverAllows,
        writesEnabled: true,
        op: { ...OPS.upstreamWrite, op: `mcp.${server}.delete_issue` },
      });
    expect(upstream("a", ["a"])).toBe("allow");
    // Claude names both `mcp__a__b__delete_issue`; the allow for `a` is not one for `a__b`.
    expect(upstream("a__b", ["a"])).toBe("ask");
    // Both normalise to the prefix `mcp__my_srv__`.
    expect(upstream("my srv", ["my_srv"])).toBe("ask");
  });

  it.each([
    ["WebFetch", "deny"],
    ["Bash", "deny"],
    ["Bash(curl:*)", "allow"],
    ["WebFetch(domain:other.example)", "allow"],
  ] as const)("canon 42: a deny on %s gives a fetch under bypass %s", (rule, expected) => {
    for (const op of [OPS.fetchRead, OPS.fetchWrite]) {
      expect(
        directCallDisposition({
          caller: "code",
          provider: "claude",
          policy: { runtimeMode: "full-access", interactionMode: "default" },
          liveMode: "bypassPermissions",
          rules: [{ behavior: "deny", rule }],
          writesEnabled: true,
          op,
          origin: "https://example.com",
        }),
      ).toBe(expected);
    }
  });

  it("a user's deny on another server's tool denies no script", () => {
    expect(
      directCallDisposition({
        caller: "code",
        provider: "claude",
        policy: { runtimeMode: "approval-required", interactionMode: "default" },
        liveMode: "default",
        rules: [{ behavior: "deny", rule: "mcp__linear__delete_issue" }],
        writesEnabled: false,
        op: OPS.onicodeRead,
      }),
    ).toBe("allow");
  });

  it("scriptDisposition takes the strictest entry", () => {
    expect(scriptDisposition([])).toBe("allow");
    expect(scriptDisposition([{ disposition: "allow" }, { disposition: "ask" }])).toBe("ask");
    expect(
      scriptDisposition([
        { disposition: "ask" },
        { disposition: "deny" },
        { disposition: "allow" },
      ]),
    ).toBe("deny");
  });
});

describe("claudePathRuleMatches", () => {
  const context = { cwd: "/repo", home: "/home/me" };
  it.each([
    [{ rule: "Read(//etc/secrets/**)" }, "/etc/secrets/a.txt", true],
    [{ rule: "Read(//etc/secrets/**)" }, "/etc/other", false],
    [{ rule: "Read(~/x)" }, "/home/me/x/y", true],
    [{ rule: "Read(/x)", source: "projectSettings" }, "/repo/x", true],
    [{ rule: "Read(/x)", source: "userSettings" }, "/home/me/.claude/x", true],
    [{ rule: "Read(/x)", source: "userSettings" }, "/repo/x", false],
    [{ rule: "Read(.env)" }, "/repo/a/b/.env", true],
    [{ rule: "Read(src/*.ts)" }, "/repo/src/a.ts", true],
    [{ rule: "Read(src/*.ts)" }, "/repo/lib/src/a.ts", false],
    [{ rule: "Read(!.env)" }, "/repo/.env", true],
    [{ rule: "Read(.env)", notInEffect: true }, "/repo/.env", false],
    [{ rule: "Read(//c/Users/me/**)" }, "C:\\Users\\me\\file", true],
  ] as const)("%o covers %s: %s", (rule, path, expected) => {
    expect(claudePathRuleMatches(rule, path, context)).toBe(expected);
  });
});
