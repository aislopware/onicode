// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { type CodeModeDisposition, oniError, type OniError } from "@onicode/contracts";
import { acpClientExecuteDisposition } from "@onicode/provider-acp/server/clientPolicy";
import type { RunCodeGrant } from "@onicode/provider-core/server/CodeModeGrants";
import { McpProviderSessions } from "@onicode/provider-core/server/McpProviderSessions";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ServerConfig from "../config.ts";
import { permissionModeForClaudeRuntimePolicy } from "../orchestration-v2/Adapters/claudePermissionMode.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { codeModeRoots, codeModeThreadDirs } from "./codeModePaths.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import {
  claudePathRuleMatches,
  directCallDisposition,
  isReadOnlySandbox,
} from "./directCallDisposition.ts";
import { FETCH_READ_OP, FETCH_WRITE_OP, liveTaint, taintUnrestricted } from "./taint.ts";
import { CodeModeServerAllows } from "./upstream/CodeModeServerAllows.ts";

const READ_RULE_TOOLS: ReadonlySet<string> = new Set(["Read"]);
/** Claude applies Edit rules to every file-editing tool, and a Read deny also blocks writes there. */
const WRITE_RULE_TOOLS: ReadonlySet<string> = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Read",
]);
/** Directories whose files run code or configure an agent or editor, at any depth. */
const PROTECTED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".agents",
  ".agent",
  ".husky",
  ".gemini",
  ".vscode",
  ".idea",
]);
const PROTECTED_CLAUDE_DIRS: ReadonlySet<string> = new Set([
  "hooks",
  "agents",
  "skills",
  "commands",
]);
/** Files Claude's own edit tools ask for at any depth: git and shell config, agent settings. */
const PROTECTED_FILES: ReadonlySet<string> = new Set([
  ".mcp.json",
  ".claude.json",
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".profile",
  ".ripgreprc",
]);
const PROTECTED_TOP_FILES: ReadonlySet<string> = new Set(["onicode.json"]);

/** The file Win32 opens for a path: each name without trailing dots or spaces or a stream. */
const win32Resolved = (value: string) =>
  value
    .split(/[\\/]/)
    .map((segment, index) =>
      index === 0 ? segment : (segment.split(":", 1)[0] ?? "").replace(/[. ]+$/, ""),
    )
    .join("/");

/**
 * A segment as APFS, NTFS or Win32 resolves it: case folded, an NTFS stream suffix and trailing
 * dots and spaces dropped. Folded on every platform; on a case-sensitive volume it fails closed.
 */
const foldSegment = (segment: string) =>
  (segment.split(":", 1)[0] ?? "").replace(/[. ]+$/, "").toLowerCase();

/** Design §4's protected paths, by their segments under a workspace root, nested ones too. */
const isProtectedRelative = (raw: ReadonlyArray<string>) => {
  const segments = raw.map(foldSegment);
  const last = segments.at(-1);
  if (last === undefined) return false;
  if (segments.length === 1 && PROTECTED_TOP_FILES.has(last)) return true;
  if (PROTECTED_FILES.has(last)) return true;
  return segments.some((segment, index) => {
    if (PROTECTED_DIRS.has(segment)) return true;
    const next = segments[index + 1];
    return (
      segment === ".claude" &&
      next !== undefined &&
      (next.startsWith("settings") || PROTECTED_CLAUDE_DIRS.has(next))
    );
  });
};
const CASE_INSENSITIVE_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "win32"]);
/** Linux's own limit; past it a write fails `ELOOP`, so nothing could land. */
const SYMLINK_HOPS_MAX = 40;
/** Server state a script never reads, beside what client file reads already refuse. */
const STATE_FILES: ReadonlySet<string> = new Set(["settings.json", "environment-id"]);

export class HubPolicy extends Context.Service<
  HubPolicy,
  {
    readonly check: (ctx: ExecContext, op: OpMeta, args: unknown) => Effect.Effect<void, OniError>;
    /** The canonical path, or the refusal. */
    readonly confineRead: (ctx: ExecContext, path: string) => Effect.Effect<string, OniError>;
    /**
     * Where a write lands, or the refusal. `noFollow` checks a symlink at its own location, its
     * parent's realpath plus its name, as removing the link does.
     */
    readonly confineWrite: (
      ctx: ExecContext,
      path: string,
      options?: { readonly noFollow?: boolean },
    ) => Effect.Effect<string, OniError>;
  }
>()("onicode/codeMode/HubPolicy") {}

type GrantDispositions = Pick<RunCodeGrant, "source" | "dispositions">;

/**
 * The launch disposition of a call's manifest entry: the one for its op and, for `oni.fetch.*`,
 * its origin, else the op's origin-less one. The agy guard path has no grant: every entry it ran
 * was `allow`.
 */
export const launchDisposition = (
  grant: GrantDispositions | undefined,
  op: string,
  origin: string | undefined,
): "allow" | "ask" => {
  if (grant === undefined) return "allow";
  const entry =
    grant.dispositions.find((candidate) => candidate.op === op && candidate.origin === origin) ??
    grant.dispositions.find((candidate) => candidate.op === op && candidate.origin === undefined);
  return entry?.disposition ?? "allow";
};

/**
 * Whether a background call may run under the live mode (canon 43). A live `ask` is covered only
 * when the entry already asked at launch and the grant still holds: a person's card always, an
 * `auto` grant only while Claude is still in `auto`, a parity grant or none never.
 */
export const liveCallCovered = (input: {
  readonly live: CodeModeDisposition;
  readonly launch: "allow" | "ask";
  readonly source: GrantDispositions["source"] | undefined;
  readonly liveMode: string;
}): boolean => {
  if (input.live === "allow") return true;
  if (input.live === "deny" || input.launch !== "ask") return false;
  return input.source === "user_card" || (input.source === "auto" && input.liveMode === "auto");
};

const fetchOrigin = (op: OpMeta, args: unknown) => {
  if (op.op !== FETCH_READ_OP && op.op !== FETCH_WRITE_OP) return undefined;
  const url =
    typeof args === "object" && args !== null ? (args as { url?: unknown }).url : undefined;
  return typeof url === "string" && URL.canParse(url) ? new URL(url).origin : undefined;
};

const modeChanged = (op: string) =>
  oniError(
    "permission_denied",
    `${op} is no longer allowed: the thread's mode or rules changed after this background script started.`,
    { reason: "mode_changed", tool: op },
  );

const pathArgument = (args: unknown) =>
  typeof args === "object" && args !== null && typeof (args as { path?: unknown }).path === "string"
    ? (args as { path: string }).path
    : undefined;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const rules = yield* Effect.serviceOption(ClaudeRuleCache.ClaudeRuleCache);
  const serverAllows = yield* Effect.serviceOption(CodeModeServerAllows);
  const sessions = yield* Effect.serviceOption(McpProviderSessions);
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const runtimePolicy = yield* RuntimePolicy.RuntimePolicyV2;
  const roots = codeModeRoots(config.stateDir);
  const home = NodeOS.homedir();

  /**
   * Where a path lands: the realpath of the nearest existing ancestor, plus the rest, so a missing
   * file still confines. A dangling symlink on the way is followed, as a write through it would.
   */
  const realPath = (value: string): Effect.Effect<string, OniError> =>
    Effect.promise(async () => {
      let pending = value;
      for (let hops = 0; hops <= SYMLINK_HOPS_MAX; hops++) {
        const missing: Array<string> = [];
        let current = pending;
        let link: string | undefined;
        for (;;) {
          try {
            return path.join(await NodeFSP.realpath(current), ...missing.toReversed());
          } catch {
            link = await NodeFSP.readlink(current).catch(() => undefined);
            if (link !== undefined) break;
            const parent = path.dirname(current);
            if (parent === current) return value;
            missing.push(path.basename(current));
            current = parent;
          }
        }
        // The link exists, so its directory does: `..` in the target starts from its real path.
        const directory = await NodeFSP.realpath(path.dirname(current)).catch(() =>
          path.dirname(current),
        );
        pending = path.join(path.resolve(directory, link), ...missing.toReversed());
      }
      return undefined;
    }).pipe(
      Effect.filterOrFail(
        (resolved) => resolved !== undefined,
        () =>
          oniError("permission_denied", `${value} goes through a symlink loop.`, {
            reason: "outside_roots",
          }),
      ),
    );

  /** Every segment folded; a drive's colon stays. */
  const foldPath = (value: string) =>
    value
      .split(path.sep)
      .map((segment, index) => (index === 0 ? segment.toLowerCase() : foldSegment(segment)))
      .join(path.sep);

  const refuse = (reason: string, message: string, data?: unknown) =>
    oniError("permission_denied", message, { reason, ...(data === undefined ? {} : { data }) });

  const confineRead = Effect.fn("HubPolicy.confineRead")(function* (ctx: ExecContext, raw: string) {
    const logical = path.resolve(ctx.cwd, raw);
    const real = yield* realPath(logical);
    const own = codeModeThreadDirs(config.stateDir, ctx.threadId);
    const [stateDir, docsRoot, ...perThread] = yield* Effect.forEach(
      [
        config.stateDir,
        roots.docs,
        roots.spills,
        roots.media,
        roots.mcpDocs,
        own.spills,
        own.media,
        own.mcpDocs,
      ],
      realPath,
    );
    const within = (root: string) => isWithinRoot(path, real, root);
    const anyThread = perThread.slice(0, 3);
    const ownThread = perThread.slice(3);
    const codeModeOwn = ownThread.some(within) || within(docsRoot!);
    if (!codeModeOwn && anyThread.some(within)) {
      return yield* refuse("other_thread_path", `${raw} belongs to another thread.`);
    }
    if (!codeModeOwn) {
      const relativeToState = path.relative(stateDir!, real);
      const internal =
        (yield* isServerInternalPath(real)) ||
        (within(stateDir!) &&
          (STATE_FILES.has(relativeToState) ||
            relativeToState === "providers" ||
            relativeToState.startsWith(`providers${path.sep}`)));
      if (internal) {
        return yield* refuse("server_internal_path", `${raw} is Onicode's own state.`);
      }
      const workspaceRoots = yield* Effect.forEach([ctx.cwd, ...ctx.extraRoots], realPath);
      if (!workspaceRoots.some(within)) {
        return yield* refuse("outside_roots", `${raw} is outside the workspace.`, {
          roots: [ctx.cwd, ...ctx.extraRoots],
        });
      }
    }
    yield* denyRules(ctx, raw, logical, real, READ_RULE_TOOLS, "read");
    return real;
  });

  /** Claude's path deny rules: the logical path against the logical anchors, the real one against the real. */
  const denyRules = Effect.fnUntraced(function* (
    ctx: ExecContext,
    raw: string,
    requested: string,
    resolved: string,
    tools: ReadonlySet<string>,
    verb: "read" | "written",
  ) {
    if (ctx.provider !== "claude" || Option.isNone(rules)) return;
    const entry = rules.value.get(ctx.threadId);
    if (entry === "unreadable") {
      return yield* oniError("permission_denied", `${raw} was not ${verb}.`, {
        reason: "denied_by_rule",
        hint: "Claude's permission rules could not be read.",
      });
    }
    // APFS and NTFS by default: a file under another letter case is the same file.
    const platform = yield* HostProcess.Platform;
    const caseInsensitive = CASE_INSENSITIVE_PLATFORMS.has(platform);
    const logical = platform === "win32" ? win32Resolved(requested) : requested;
    const real = platform === "win32" ? win32Resolved(resolved) : resolved;
    const realAnchors = {
      cwd: yield* realPath(ctx.cwd),
      home: yield* realPath(home),
      caseInsensitive,
    };
    const denying = entry.find(
      (rule) =>
        rule.behavior === "deny" &&
        tools.has(rule.rule.split("(", 1)[0] ?? "") &&
        (claudePathRuleMatches(rule, logical, { cwd: ctx.cwd, home, caseInsensitive }) ||
          claudePathRuleMatches(rule, real, realAnchors)),
    );
    if (denying !== undefined) {
      return yield* refuse("denied_by_rule", `A Claude deny rule covers ${raw}.`, {
        rule: denying.rule,
      });
    }
  });

  // Per exec: a recursive remove confines every entry under one root.
  const hooksDirectories = new WeakMap<ExecContext, Map<string, string | null>>();
  const hooksDirectoryOf = Effect.fnUntraced(function* (ctx: ExecContext, root: string) {
    const known = hooksDirectories.get(ctx) ?? new Map<string, string | null>();
    hooksDirectories.set(ctx, known);
    const cached = known.get(root);
    if (cached !== undefined) return cached;
    const found = yield* hooksDirectory(root);
    known.set(root, found);
    return found;
  });

  /** The directory a push's hooks come from (`core.hooksPath` or the git dir's); null outside a repository. */
  const hooksDirectory = (root: string) =>
    git
      .execute({
        operation: "HubPolicy.hooksDirectory",
        cwd: root,
        args: ["rev-parse", "--git-path", "hooks"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.flatMap((result) => {
          const answer = result.stdout.trim();
          return result.exitCode === 0 && answer !== ""
            ? realPath(path.resolve(root, answer))
            : Effect.succeed(null);
        }),
        Effect.orElseSucceed(() => null),
      );

  /** The repository a write lands in: the nearest directory up to `root` that holds `.git`. */
  const enclosingRepository = (root: string, real: string) =>
    Effect.promise(async () => {
      for (let dir = path.dirname(real); isWithinRoot(path, dir, root); dir = path.dirname(dir)) {
        const marked = await NodeFSP.lstat(path.join(dir, ".git")).then(
          () => true,
          () => false,
        );
        if (marked || dir === root) return dir;
      }
      return root;
    });

  const confineWrite = Effect.fn("HubPolicy.confineWrite")(function* (
    ctx: ExecContext,
    raw: string,
    options?: { readonly noFollow?: boolean },
  ) {
    const logical = path.resolve(ctx.cwd, raw);
    const real =
      options?.noFollow === true
        ? path.join(yield* realPath(path.dirname(logical)), path.basename(logical))
        : yield* realPath(logical);
    const within = (root: string) => isWithinRoot(path, real, root);
    const [stateDir, ...readOnlyRoots] = yield* Effect.forEach(
      [config.stateDir, roots.spills, roots.media, roots.docs, roots.mcpDocs],
      realPath,
    );
    if (readOnlyRoots.some(within)) {
      return yield* refuse("read_only_root", `${raw} is in code mode's read-only files.`);
    }
    if ((yield* isServerInternalPath(real)) || within(stateDir!)) {
      return yield* refuse("server_internal_path", `${raw} is Onicode's own state.`);
    }
    const workspaceRoots = yield* Effect.forEach([ctx.cwd, ...ctx.extraRoots], realPath);
    const root = workspaceRoots.find(within);
    if (root === undefined) {
      return yield* refuse("outside_roots", `${raw} is outside the workspace.`, {
        roots: [ctx.cwd, ...ctx.extraRoots],
      });
    }
    // A nested repository's own `core.hooksPath` runs on a push from inside it.
    const repository = yield* enclosingRepository(root, real);
    const hooks = yield* Effect.forEach(
      repository === root ? [root] : [root, repository],
      (directory) => hooksDirectoryOf(ctx, directory),
    );
    if (
      isProtectedRelative(path.relative(root, real).split(path.sep)) ||
      hooks.some((found) => found !== null && isWithinRoot(path, foldPath(real), foldPath(found)))
    ) {
      return yield* refuse("protected_path", `${raw} is a protected path.`);
    }
    yield* denyRules(ctx, raw, logical, real, WRITE_RULE_TOOLS, "written");
    return real;
  });

  /** A background exec has no turn: every call is judged against the thread as it is now. */
  const checkLive = Effect.fnUntraced(function* (ctx: ExecContext, op: OpMeta, args: unknown) {
    const thread = yield* projections
      .getThread(ctx.threadId)
      .pipe(
        Effect.mapError(() =>
          oniError("internal", "The thread could not be read.", { tool: op.op }),
        ),
      );
    const policy = yield* runtimePolicy
      .resolve({ thread, modelSelection: thread.modelSelection })
      .pipe(Effect.mapError(() => modeChanged(op.op)));
    const liveMode =
      ctx.provider === "claude"
        ? permissionModeForClaudeRuntimePolicy(policy)
        : ctx.provider === "generic"
          ? policy.runtimeMode
          : Option.isSome(sessions)
            ? ((yield* sessions.value.liveSessionMode(ctx.threadId)) ?? "default")
            : "default";
    const origin = fetchOrigin(op, args);
    // A revoked server allow fails the next call of a script launched under it (canon 45).
    const allowed =
      op.server === "upstream" && Option.isSome(serverAllows)
        ? yield* serverAllows.value.list(ctx.threadId)
        : [];
    const claude = ctx.provider === "claude" && Option.isSome(rules) ? rules.value : undefined;
    const direct = directCallDisposition({
      caller: "code",
      provider: ctx.provider,
      policy,
      liveMode,
      rules: claude === undefined ? "none" : claude.get(ctx.threadId),
      serverAllows: allowed,
      managedOnly: claude?.managedOnly(ctx.threadId),
      writesEnabled: true,
      op,
      origin,
      ...(ctx.provider === "antigravity"
        ? {
            acpBase: acpClientExecuteDisposition({
              runtimeMode: policy.runtimeMode,
              cwd: policy.cwd ?? null,
              approvalPolicy: policy.approvalPolicy,
              sandboxPolicy: policy.sandboxPolicy,
            }),
          }
        : {}),
    });
    // §2.5's static rule, under the live mode: a launch under full access or bypass skipped it.
    const live = liveTaint({
      disposition: direct,
      call: { op, origin },
      sinks: ctx.sinks,
      readsUntrusted: ctx.readsUntrusted,
      unrestricted: taintUnrestricted({
        provider: ctx.provider,
        runtimeMode: policy.runtimeMode,
        liveMode,
      }),
      approvalNever: policy.approvalPolicy === "never",
    });
    const covered = liveCallCovered({
      live,
      launch: launchDisposition(ctx.grant, op.op, origin),
      source: ctx.grant?.source,
      liveMode,
    });
    if (!covered) return yield* modeChanged(op.op);
  });

  const check = Effect.fn("HubPolicy.check")(function* (
    ctx: ExecContext,
    op: OpMeta,
    args: unknown,
  ) {
    if (ctx.isBackground()) yield* checkLive(ctx, op, args);
    // Canon 26: agy has no user rules, so in plan or a read-only sandbox an upstream read asks too.
    const agyUpstreamReadOnly =
      ctx.provider === "antigravity" &&
      op.server === "upstream" &&
      (ctx.policy.interactionMode === "plan" || isReadOnlySandbox(ctx.policy.sandboxPolicy));
    if (
      (agyUpstreamReadOnly || (op.access === "write" && ctx.policy.interactionMode === "plan")) &&
      ctx.grant?.source !== "user_card"
    ) {
      return yield* oniError(
        "permission_denied",
        agyUpstreamReadOnly
          ? `${op.op} calls the user's own MCP server, and in this mode that needs the user's approval.`
          : `${op.op} writes, and plan mode needs the user's approval for that.`,
        {
          reason: "plan_write_unapproved",
          tool: op.op,
        },
      );
    }
    if (op.op.startsWith("oni.fs.")) {
      const target = pathArgument(args);
      if (target === undefined) return;
      // A recursive remove checks every entry in OniFs, inside its workspace lease.
      if (op.access === "write")
        yield* confineWrite(ctx, target, { noFollow: op.op === "oni.fs.remove" });
      else yield* confineRead(ctx, target);
    }
  });

  return HubPolicy.of({ check, confineRead, confineWrite });
});

export const layer = Layer.effect(HubPolicy, make);
