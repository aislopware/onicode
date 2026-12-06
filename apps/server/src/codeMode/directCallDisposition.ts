import type { CodeModeDisposition } from "@onicode/contracts";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";

import type { CodeModeProvider } from "./CodeModeContext.ts";
import type { OpSpec } from "./CodeModeRegistry.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP, isLoopbackLiteralUrl } from "./taint.ts";
import { parseUpstreamOp } from "./upstream/upstreamOps.ts";

export interface ClaudeRule {
  readonly behavior: "allow" | "deny" | "ask";
  readonly rule: string;
  readonly notInEffect?: boolean | undefined;
  /** The settings source the rule came from; anchors a `/p` path pattern. */
  readonly source?: string | undefined;
}

export type ClaudeRules = ReadonlyArray<ClaudeRule>;

export type DispositionOp = Pick<
  OpSpec,
  "op" | "server" | "tool" | "access" | "directOnly" | "directEquivalent"
>;

export interface DirectCallDispositionInput {
  /** "direct" is agy only: Claude's CLI and tier-2 providers decide their own direct calls. */
  readonly caller: "direct" | "code";
  readonly provider: CodeModeProvider;
  readonly policy: Pick<
    ProviderAdapterV2RuntimePolicy,
    "runtimeMode" | "approvalPolicy" | "sandboxPolicy"
  > & {
    readonly interactionMode?: ProviderAdapterV2RuntimePolicy["interactionMode"] | undefined;
  };
  /** Claude `permission_mode`, agy session mode, the runtime mode on tier 2. */
  readonly liveMode: string;
  readonly rules: ClaudeRules | "unreadable" | "none";
  /**
   * Canon 45: the servers the thread allowed, matched by exact name. Claude honours them beside its
   * own rules, except under `managedOnly`, where only managed rules hold.
   */
  readonly serverAllows?: ReadonlyArray<string> | undefined;
  readonly managedOnly?: boolean | undefined;
  readonly writesEnabled: boolean;
  readonly op: DispositionOp;
  readonly origin?: string | undefined;
  /** agy only: `acpPermissionDisposition` for a direct call, `acpClientExecuteDisposition` for code. */
  readonly acpBase?: CodeModeDisposition | undefined;
}

const RUN_CODE_RULE_NAME = "mcp__onicode__run_code";
/** Servers whose `mcp__<server>__*` allow Onicode itself sets: turning the surface on is the consent. */
const PRE_ALLOWED_SERVERS: ReadonlySet<string> = new Set(["onicode", "browser", "computer"]);
const EDIT_TOOL_PARTS: ReadonlySet<string> = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
]);

const escapeRegExp = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

const globMatches = (pattern: string, name: string) =>
  new RegExp(`^${pattern.split("*").map(escapeRegExp).join(".*")}$`).test(name);

const ruleToolPart = (rule: string) => rule.split("(", 1)[0] ?? rule;
const ruleHasSpecifier = (rule: string) => rule.includes("(");

/**
 * Whether a rule names a tool: its tool part glob-matched (`*` = any run) against `name`, and a
 * bare server rule `mcp__<s>` matching every tool of that server.
 */
const claudeRuleMatches = (rule: Pick<ClaudeRule, "rule" | "notInEffect">, name: string) => {
  if (rule.notInEffect === true) return false;
  const tool = ruleToolPart(rule.rule);
  if (globMatches(tool, name)) return true;
  return /^mcp__[^_]+(?:_[^_]+)*$/.test(tool) && !tool.slice(5).includes("__")
    ? name.startsWith(`${tool}__`)
    : false;
};

const isFetchOp = (op: DispositionOp) => op.op === FETCH_READ_OP || op.op === FETCH_WRITE_OP;

/**
 * Canon 42: `oni.fetch` stands in for Claude's own `WebFetch` and `curl`, so a bare rule on either
 * tool reaches it, as does a `WebFetch(domain:…)` rule on the origin's host.
 */
export const fetchRuleCovers = (
  rule: Pick<ClaudeRule, "rule" | "notInEffect">,
  origin: string | undefined,
) => {
  if (rule.notInEffect === true) return false;
  if (rule.rule === "WebFetch" || rule.rule === "Bash") return true;
  const domain = /^WebFetch\(domain:(.+)\)$/.exec(rule.rule)?.[1];
  if (domain === undefined || origin === undefined || !URL.canParse(origin)) return false;
  return globMatches(domain.toLowerCase(), new URL(origin).hostname);
};

const ruleNameOf = (op: DispositionOp) => op.directEquivalent ?? `mcp__${op.server}__${op.tool}`;

const isBareRuleName = (name: string) => !name.startsWith("mcp__");

const ruleMatchesOp = (
  rule: ClaudeRule,
  op: DispositionOp,
  behavior: "deny" | "ask",
  origin?: string,
) => {
  if (rule.notInEffect === true) return false;
  // An origin-less row's host is known only at call time, where the fetch run refuses it.
  if (isFetchOp(op) && fetchRuleCovers(rule, origin)) return true;
  const name = ruleNameOf(op);
  if (!isBareRuleName(name)) {
    return claudeRuleMatches(rule, name) || claudeRuleMatches(rule, RUN_CODE_RULE_NAME);
  }
  // A bare stand-in (`Read`, `Edit`) is reached only by rules on that tool, plus an exact run_code rule.
  if (rule.rule === RUN_CODE_RULE_NAME) return true;
  const tool = ruleToolPart(rule.rule);
  const named = tool === name || (name === "Edit" && EDIT_TOOL_PARTS.has(tool));
  if (!named) return false;
  // A path deny is known only at call time, where HubPolicy refuses it; nothing in a script can ask.
  return behavior === "ask" || !ruleHasSpecifier(rule.rule);
};

export const isReadOnlySandbox = (sandboxPolicy: unknown) =>
  typeof sandboxPolicy === "object" &&
  sandboxPolicy !== null &&
  (sandboxPolicy as { readonly type?: unknown }).type === "readOnly";

/**
 * Tier 2: no provider rules or boundary, only Onicode's runtime mode. Reads run; a write (and an
 * `oni.fetch` that leaves loopback) is refused in plan or a read-only sandbox, runs under Full
 * access and Auto, and otherwise asks on Onicode's own card.
 */
const genericDisposition = (
  input: DirectCallDispositionInput,
  isRead: boolean,
  askOrDeny: CodeModeDisposition,
): CodeModeDisposition => {
  const { op, policy } = input;
  const offLoopbackFetch =
    op.op === FETCH_WRITE_OP ||
    (op.op === FETCH_READ_OP &&
      (input.origin === undefined || !isLoopbackLiteralUrl(input.origin)));
  if (isRead && !offLoopbackFetch) return "allow";
  if (policy.interactionMode === "plan" || isReadOnlySandbox(policy.sandboxPolicy)) return "deny";
  if (policy.runtimeMode === "full-access" || policy.runtimeMode === "auto") return "allow";
  const server = op.server === "upstream" ? parseUpstreamOp(op.op)?.server : undefined;
  if (server !== undefined && (input.serverAllows ?? []).includes(server)) return "allow";
  if (op.directEquivalent === "Edit" && policy.runtimeMode === "auto-accept-edits") return "allow";
  return askOrDeny;
};

export const directCallDisposition = (input: DirectCallDispositionInput): CodeModeDisposition => {
  const { caller, provider, policy, op } = input;
  const never = policy.approvalPolicy === "never";
  const askOrDeny: CodeModeDisposition = never ? "deny" : "ask";
  const isRead = op.access === "read" || op.access === "plan_safe";
  const code = caller === "code";
  const rules = input.rules === "none" || input.rules === "unreadable" ? [] : input.rules;

  // Row 1
  if (code && op.directOnly) return "deny";
  // Row 2
  if (code && op.access === "write" && !input.writesEnabled) return "deny";
  if (provider === "generic") return genericDisposition(input, isRead, askOrDeny);
  if (provider === "claude") {
    // Row 3
    if (code && input.rules === "unreadable") return askOrDeny;
    // Rows 4–5
    if (
      rules.some(
        (rule) => rule.behavior === "deny" && ruleMatchesOp(rule, op, "deny", input.origin),
      )
    ) {
      return "deny";
    }
    if (
      rules.some((rule) => rule.behavior === "ask" && ruleMatchesOp(rule, op, "ask", input.origin))
    ) {
      return askOrDeny;
    }
  }
  // Row 7 (step 4): a tool of the user's own MCP server gets what its direct call would get.
  if (code && op.server === "upstream") {
    const readOnly = isReadOnlySandbox(policy.sandboxPolicy) || policy.interactionMode === "plan";
    const server = parseUpstreamOp(op.op)?.server;
    const threadAllowed =
      server !== undefined &&
      (input.serverAllows ?? []).includes(server) &&
      !(provider === "claude" && input.managedOnly === true);
    const allowed =
      threadAllowed ||
      rules.some(
        (rule) =>
          rule.behavior === "allow" &&
          // A session rule is lost on a CLI restart and revocable only inside another answer.
          rule.source !== "session" &&
          claudeRuleMatches(rule, ruleNameOf(op)),
      );
    if (provider === "claude") {
      if (op.access === "write" && readOnly) return askOrDeny;
      if (input.liveMode === "bypassPermissions" || allowed) return "allow";
      return input.liveMode === "dontAsk" || never ? "deny" : "ask";
    }
    // agy: plan and a read-only sandbox ask even for reads (canon 26).
    if (readOnly) return askOrDeny;
    const base = input.acpBase ?? "ask";
    if (base === "deny") return "deny";
    if (allowed) return "allow";
    return policy.runtimeMode === "auto" ? "ask" : base;
  }
  // Row 6
  if (code && op.access === "write" && policy.interactionMode === "plan") return askOrDeny;
  // Row 7a: a stand-in for the provider's own file edit takes the provider's own answer.
  if (code && op.directEquivalent === "Edit") {
    if (provider === "claude") {
      if (["acceptEdits", "auto", "bypassPermissions"].includes(input.liveMode)) return "allow";
      return input.liveMode === "dontAsk" || never ? "deny" : "ask";
    }
    if (input.acpBase === "deny") return "deny";
    // An Auto session agy degraded to `default` asks Onicode for its own edits, and Onicode asks.
    const autoEdits =
      policy.runtimeMode === "auto"
        ? input.liveMode === "auto"
        : ["auto-accept-edits", "full-access"].includes(policy.runtimeMode);
    if (autoEdits && (policy.approvalPolicy === undefined || never)) return "allow";
    if (policy.runtimeMode === "auto") return "ask";
    return input.acpBase ?? "ask";
  }
  // Row 7b: oni.fetch stands in for the provider's own curl, so the Onicode pre-allow is not its
  // consent. Only a read of a loopback-literal origin stays an Onicode read (rows 8–9); a write
  // there asks as `curl -X POST localhost:…` through Bash would (a deliberate step past §2.6).
  if (
    code &&
    (op.op === FETCH_WRITE_OP ||
      (op.op === FETCH_READ_OP &&
        (input.origin === undefined || !isLoopbackLiteralUrl(input.origin))))
  ) {
    if (provider === "claude") {
      if (input.liveMode === "bypassPermissions") return "allow";
      return input.liveMode === "dontAsk" || never ? "deny" : "ask";
    }
    if (input.acpBase === "deny") return "deny";
    // agy's own curl asks under an approval policy and is refused in a read-only sandbox.
    if (
      policy.runtimeMode === "full-access" &&
      (policy.approvalPolicy === undefined || never) &&
      !isReadOnlySandbox(policy.sandboxPolicy)
    ) {
      return "allow";
    }
    return askOrDeny;
  }
  // Row 8
  if (provider === "claude") {
    if (isRead) return "allow";
    if (isReadOnlySandbox(policy.sandboxPolicy)) return askOrDeny;
    return PRE_ALLOWED_SERVERS.has(op.server) ? "allow" : askOrDeny;
  }
  // Row 9: agy, both callers.
  const readOnly =
    isReadOnlySandbox(policy.sandboxPolicy) || (code && policy.interactionMode === "plan");
  if (readOnly && (isRead || op.tool === "tool_search")) return "allow";
  const base = input.acpBase ?? "ask";
  if (base === "deny") return "deny";
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || never) &&
    (op.server === "onicode" || (code && (op.server === "browser" || op.server === "computer")))
  ) {
    return "allow";
  }
  if (policy.runtimeMode === "auto") return "ask";
  return base;
};

/**
 * Canon 44: the PreToolUse hook may leave a script that asks to Claude's `auto` classifier only
 * when no inner ask rule asked for it and no allow rule would let the CLI skip the classifier.
 */
export const claudeHookMayDefer = (input: {
  readonly liveMode: string;
  readonly rules: ClaudeRules | "unreadable" | "none";
  readonly ops: ReadonlyArray<DispositionOp>;
}) => {
  if (input.liveMode !== "auto" || input.rules === "unreadable") return false;
  const rules = input.rules === "none" ? [] : input.rules;
  const innerAsk = rules.some(
    (rule) => rule.behavior === "ask" && input.ops.some((op) => ruleMatchesOp(rule, op, "ask")),
  );
  const allowsRunCode = rules.some(
    (rule) => rule.behavior === "allow" && claudeRuleMatches(rule, RUN_CODE_RULE_NAME),
  );
  return !innerAsk && !allowsRunCode;
};

export const scriptDisposition = (
  entries: ReadonlyArray<{ readonly disposition: CodeModeDisposition }>,
): CodeModeDisposition =>
  entries.some((entry) => entry.disposition === "deny")
    ? "deny"
    : entries.some((entry) => entry.disposition === "ask")
      ? "ask"
      : "allow";

/** Claude's POSIX form of a Windows path: `C:\a\b` → `/c/a/b`. */
const posixPath = (path: string) =>
  /^[A-Za-z]:[\\/]/.test(path)
    ? `/${path[0]!.toLowerCase()}${path.slice(2).replace(/\\/g, "/")}`
    : path.replace(/\\/g, "/");

const trimSlashes = (path: string) => path.replace(/\/+$/, "");

const pathGlob = (pattern: string, caseInsensitive: boolean) => {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`^${source}$`, caseInsensitive ? "i" : "");
};

const SETTINGS_DIRECTORY_SOURCES_AT_HOME: ReadonlySet<string> = new Set(["userSettings"]);

/**
 * Whether a `Read(…)`/`Edit(…)` rule's path pattern covers `absPath`, per Claude's gitignore
 * reading: `//p` absolute, `~/p` home, `/p` the settings source's directory, else under cwd (a
 * pattern with no slash at any depth). A match on any ancestor counts. `!` negations carve nothing
 * out, which is stricter than Claude, never looser.
 */
export const claudePathRuleMatches = (
  rule: Pick<ClaudeRule, "rule" | "notInEffect" | "source">,
  absPath: string,
  context: {
    readonly cwd: string;
    readonly home: string;
    /** A case-insensitive volume: the same file under any letter case. */
    readonly caseInsensitive?: boolean | undefined;
  },
): boolean => {
  if (rule.notInEffect === true) return false;
  const open = rule.rule.indexOf("(");
  if (open < 0 || !rule.rule.endsWith(")")) return false;
  let pattern = rule.rule.slice(open + 1, -1).trim();
  if (pattern.startsWith("!")) pattern = pattern.slice(1);
  if (pattern.length === 0) return false;
  const cwd = trimSlashes(posixPath(context.cwd));
  const home = trimSlashes(posixPath(context.home));
  const path = trimSlashes(posixPath(absPath));
  let anchored: string;
  if (pattern.startsWith("//")) {
    anchored = pattern.slice(1);
  } else if (pattern.startsWith("~/")) {
    anchored = `${home}/${pattern.slice(2)}`;
  } else if (pattern.startsWith("/")) {
    const base = SETTINGS_DIRECTORY_SOURCES_AT_HOME.has(rule.source ?? "")
      ? `${home}/.claude`
      : cwd;
    anchored = `${base}${pattern}`;
  } else {
    const relative = pattern.startsWith("./") ? pattern.slice(2) : pattern;
    anchored = trimSlashes(relative).includes("/") ? `${cwd}/${relative}` : `${cwd}/**/${relative}`;
  }
  const matcher = pathGlob(trimSlashes(anchored), context.caseInsensitive === true);
  for (let candidate = path; candidate.length > 0;) {
    if (matcher.test(candidate)) return true;
    const slash = candidate.lastIndexOf("/");
    if (slash <= 0) break;
    candidate = candidate.slice(0, slash);
  }
  return false;
};
