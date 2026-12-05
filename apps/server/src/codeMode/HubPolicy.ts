// @effect-diagnostics nodeBuiltinImport:off - Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { oniError, type OniError } from "@onicode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as ClaudeRuleCache from "../orchestration-v2/Adapters/ClaudeRuleCache.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import type { ExecContext } from "./CodeModeContext.ts";
import { codeModeRoots, codeModeThreadDirs } from "./codeModePaths.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import { claudePathRuleMatches } from "./directCallDisposition.ts";

const READ_RULE_TOOLS: ReadonlySet<string> = new Set(["Read"]);
/** Server state a script never reads, beside what client file reads already refuse. */
const STATE_FILES: ReadonlySet<string> = new Set(["settings.json", "environment-id"]);

export class HubPolicy extends Context.Service<
  HubPolicy,
  {
    readonly check: (ctx: ExecContext, op: OpMeta, args: unknown) => Effect.Effect<void, OniError>;
    /** The canonical path, or the refusal. */
    readonly confineRead: (ctx: ExecContext, path: string) => Effect.Effect<string, OniError>;
  }
>()("onicode/codeMode/HubPolicy") {}

const pathArgument = (args: unknown) =>
  typeof args === "object" && args !== null && typeof (args as { path?: unknown }).path === "string"
    ? (args as { path: string }).path
    : undefined;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const rules = yield* Effect.serviceOption(ClaudeRuleCache.ClaudeRuleCache);
  const roots = codeModeRoots(config.stateDir);
  const home = NodeOS.homedir();

  /** Realpath of the nearest existing ancestor, plus the rest: a missing file still confines. */
  const realPath = (value: string): Effect.Effect<string> =>
    Effect.promise(async () => {
      const missing: Array<string> = [];
      let current = value;
      for (;;) {
        try {
          return path.join(await NodeFSP.realpath(current), ...missing.reverse());
        } catch {
          const parent = path.dirname(current);
          if (parent === current) return value;
          missing.push(path.basename(current));
          current = parent;
        }
      }
    });

  const refuse = (reason: string, message: string, data?: unknown) =>
    oniError("permission_denied", message, { reason, ...(data === undefined ? {} : { data }) });

  const confineRead = Effect.fn("HubPolicy.confineRead")(function* (ctx: ExecContext, raw: string) {
    const logical = path.resolve(ctx.cwd, raw);
    const real = yield* realPath(logical);
    const own = codeModeThreadDirs(config.stateDir, ctx.threadId);
    const [stateDir, spillsRoot, mediaRoot, docsRoot, ownSpills, ownMedia] = yield* Effect.forEach(
      [config.stateDir, roots.spills, roots.media, roots.docs, own.spills, own.media],
      realPath,
    );
    const within = (root: string) => isWithinRoot(path, real, root);
    const codeModeOwn = within(ownSpills!) || within(ownMedia!) || within(docsRoot!);
    if (!codeModeOwn && (within(spillsRoot!) || within(mediaRoot!))) {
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
    if (ctx.provider === "claude" && Option.isSome(rules)) {
      const entry = rules.value.get(ctx.threadId);
      if (entry === "unreadable") {
        return yield* oniError("permission_denied", `${raw} was not read.`, {
          reason: "denied_by_rule",
          hint: "Claude's permission rules could not be read.",
        });
      }
      // The logical path against the logical anchors, the real path against the real ones.
      const realAnchors = { cwd: yield* realPath(ctx.cwd), home: yield* realPath(home) };
      const denying = entry.find(
        (rule) =>
          rule.behavior === "deny" &&
          READ_RULE_TOOLS.has(rule.rule.split("(", 1)[0] ?? "") &&
          (claudePathRuleMatches(rule, logical, { cwd: ctx.cwd, home }) ||
            claudePathRuleMatches(rule, real, realAnchors)),
      );
      if (denying !== undefined) {
        return yield* refuse("denied_by_rule", `A Claude deny rule covers ${raw}.`, {
          rule: denying.rule,
        });
      }
    }
    return real;
  });

  const check = Effect.fn("HubPolicy.check")(function* (
    ctx: ExecContext,
    op: OpMeta,
    args: unknown,
  ) {
    if (op.access === "write") {
      return yield* oniError("permission_denied", `${op.op} writes, and code mode is read-only.`, {
        reason: "read_only_step",
        tool: op.op,
      });
    }
    if (op.op.startsWith("oni.fs.")) {
      const target = pathArgument(args);
      if (target !== undefined) yield* confineRead(ctx, target);
    }
  });

  return HubPolicy.of({ check, confineRead });
});

export const layer = Layer.effect(HubPolicy, make);
