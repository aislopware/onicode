import {
  type CodeModeDisposition,
  type CodeModeManifestEntry,
  type OniError,
  type ProviderApprovalPushHooks,
  type RunCodeInput,
  type ThreadId,
} from "@onicode/contracts";
import { acpClientExecuteDisposition } from "@onicode/provider-acp/server/clientPolicy";
import type { OnicodeApprovalCard } from "@onicode/provider-acp/server/adapter";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pushHooksQuestion } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import { canonicalJson, runCodeInputDigest, runCodeSha256, sha256Hex } from "./codeModeHash.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";
import { type CodeModeCwdPushHooks, CodeModePushHooks } from "./CodeModePushHooks.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import {
  type ClaudeRules,
  directCallDisposition,
  scriptDisposition,
} from "./directCallDisposition.ts";
import {
  applyTaint,
  FETCH_READ_OP,
  FETCH_WRITE_OP,
  type TaintSummary,
  taintUnrestricted,
} from "./taint.ts";

export const CODE_MODE_CARD_MAX_ENTRIES = 200;
/** Read by the boundary's callers, never by the policy. */
export const CODE_MODE_WRITES_ENABLED = true;
/** The card line old clients show for a `background: true` run. */
export const BACKGROUND_CARD_LINE = "Runs in the background for up to 6 h after this turn.";
const TAINT_CARD_LINE = "Reads untrusted content, then publishes";

export interface BoundaryInput {
  readonly threadId: ThreadId;
  readonly provider: CodeModeProvider;
  readonly input: RunCodeInput;
  readonly policy: Pick<
    ProviderAdapterV2RuntimePolicy,
    "runtimeMode" | "interactionMode" | "approvalPolicy" | "sandboxPolicy" | "cwd" | "workspace"
  >;
  readonly liveMode: string;
  readonly rules: ClaudeRules | "unreadable" | "none";
  readonly writesEnabled: boolean;
  readonly fullAccess: boolean;
}

export interface BoundaryDecision {
  readonly _tag: "Allow" | "Ask" | "Deny" | "Reject";
  /** The script as the agent sent it, for the card. */
  readonly script: string;
  /** Absent only on a `Reject` whose script did not analyse. */
  readonly manifest?: Manifest | undefined;
  readonly entries: ReadonlyArray<CodeModeManifestEntry>;
  readonly inputDigest: string;
  readonly codeSha256: string;
  readonly manifestDigest: string;
  readonly pushHooksByCwd?: Readonly<Record<string, ProviderApprovalPushHooks>> | undefined;
  /** Beside `pushHooksByCwd`: what an approval of the card writes into the grant, by cwd. */
  readonly pushDigests?: Readonly<Record<string, string>> | undefined;
  readonly error?: OniError | undefined;
  /** `run_code({ background: true })`: the card says the script outlives the turn. */
  readonly background?: true | undefined;
  /** The script reads untrusted content and publishes: its sinks were raised to `ask`. */
  readonly taint?: TaintSummary | undefined;
}

/**
 * §4.3: the hooks the script's pushes would run, by cwd, below Full access. A head that is not a
 * constant, or does not resolve, fails `push_target_unresolved`.
 */
export const scriptPushHooks = Effect.fnUntraced(function* (
  pushHooks: CodeModePushHooks["Service"],
  input: {
    readonly manifest: Pick<Manifest, "pushHeads">;
    readonly threadId: ThreadId;
    readonly fullAccess: boolean;
    readonly policy: Pick<ProviderAdapterV2RuntimePolicy, "interactionMode">;
  },
) {
  // Full access runs the repository's hooks unasked, except in plan (`projectCommandsForAgent`).
  const runsHooksUnasked = input.fullAccess && input.policy.interactionMode !== "plan";
  if (input.manifest.pushHeads.length === 0 || runsHooksUnasked) return {};
  const targets = yield* pushHooks.resolveTargets(input.manifest, input.threadId);
  return yield* pushHooks.read(targets);
});

const mapHooks = <A>(
  hooks: Readonly<Record<string, CodeModeCwdPushHooks>>,
  f: (hooks: CodeModeCwdPushHooks) => A,
) => Object.fromEntries(Object.entries(hooks).map(([cwd, value]) => [cwd, f(value)]));

const byOp = new Map(CODE_MODE_OP_CATALOGUE.map((op) => [op.op, op]));

/**
 * One row per op the script may call: each exact call in the catalogue, and every catalogued op
 * under each `wild` namespace. `mcp`-rooted entries are step 4's.
 */
export const expandManifest = (
  manifest: Pick<Manifest, "calls" | "wild" | "fetches">,
  _threadId: ThreadId,
): Effect.Effect<ReadonlyArray<OpMeta>, OniError> =>
  Effect.sync(() => {
    const names = new Set<string>();
    for (const call of manifest.calls) if (byOp.has(call)) names.add(call);
    for (const fetch of manifest.fetches) names.add(fetch.op);
    for (const wild of manifest.wild) {
      for (const op of CODE_MODE_OP_CATALOGUE) {
        if (op.op === wild || op.op.startsWith(`${wild}.`)) names.add(op.op);
      }
    }
    return [...names].toSorted().map((name) => byOp.get(name)!);
  });

const isFetchOp = (op: string) => op === FETCH_READ_OP || op === FETCH_WRITE_OP;

/**
 * One row per op, and for `oni.fetch.*` one per distinct origin its call sites fold to; an op a
 * `wild` namespace reached, or a site whose URL does not fold, adds an origin-less row.
 */
export const manifestRows = (
  manifest: Pick<Manifest, "wild" | "fetches">,
  ops: ReadonlyArray<OpMeta>,
): ReadonlyArray<{ readonly op: OpMeta; readonly origin?: string }> =>
  ops.flatMap((op) => {
    if (!isFetchOp(op.op)) return [{ op }];
    const sites = manifest.fetches.filter((fetch) => fetch.op === op.op);
    const reachedWild = manifest.wild.some(
      (wild) => op.op === wild || op.op.startsWith(`${wild}.`),
    );
    const origins = new Set(sites.map((site) => site.origin));
    if (reachedWild || origins.size === 0) origins.add(undefined);
    return [...origins].map((origin) => (origin === undefined ? { op } : { op, origin }));
  });

/** sha256 of the sorted, unique op names of the expansion: a tool that appears later changes it. */
export const expansionDigest = (ops: ReadonlyArray<Pick<OpMeta, "op">>) =>
  sha256Hex(canonicalJson([...new Set(ops.map((op) => op.op))].toSorted()));

const decisionTag = (disposition: CodeModeDisposition) =>
  disposition === "allow" ? "Allow" : disposition === "ask" ? "Ask" : "Deny";

const summaryLine = (entry: CodeModeManifestEntry) =>
  `- ${entry.op}${isFetchOp(entry.op) ? ` ${entry.origin ?? "any origin"}` : ""} (${entry.access}${entry.disposition === "allow" ? "" : `, ${entry.disposition}`})`;

export class CodeModeBoundary extends Context.Service<
  CodeModeBoundary,
  {
    readonly decide: (input: BoundaryInput) => Effect.Effect<BoundaryDecision>;
    readonly card: (decision: BoundaryDecision) => OnicodeApprovalCard;
  }
>()("onicode/codeMode/CodeModeBoundary") {}

const make = Effect.gen(function* () {
  const analyser = yield* CodeModeManifestAnalyser.CodeModeManifestAnalyser;
  const pushHooks = yield* CodeModePushHooks;

  const decide = Effect.fn("CodeMode.decide")(function* (input: BoundaryInput) {
    const inputDigest = runCodeInputDigest(input.input);
    const codeSha256 = runCodeSha256(input.input);
    const script = input.input.code;
    const background = input.input.background === true ? { background: true as const } : {};
    const reject = (error: OniError): BoundaryDecision => ({
      _tag: "Reject",
      script,
      ...background,
      entries: [],
      inputDigest,
      codeSha256,
      manifestDigest: "",
      error,
    });
    const analysed = yield* analyser.analyse(input.input.code).pipe(Effect.result);
    if (analysed._tag === "Failure") return reject(analysed.failure);
    const manifest = analysed.success;
    const expanded = yield* expandManifest(manifest, input.threadId).pipe(Effect.result);
    if (expanded._tag === "Failure") return reject(expanded.failure);
    const ops = expanded.success;
    const acpBase =
      input.provider === "antigravity" ? acpClientExecuteDisposition(input.policy) : undefined;
    const rows = manifestRows(manifest, ops).map(({ op, origin }) => ({
      op,
      origin,
      disposition: directCallDisposition({
        caller: "code",
        provider: input.provider,
        policy: input.policy,
        liveMode: input.liveMode,
        rules: input.rules,
        writesEnabled: input.writesEnabled,
        op,
        ...(origin === undefined ? {} : { origin }),
        ...(acpBase === undefined ? {} : { acpBase }),
      }),
    }));
    // §2.5: a script that reads untrusted content and publishes asks before each publish.
    const tainted = applyTaint({
      entries: rows,
      unrestricted: taintUnrestricted({
        runtimeMode: input.policy.runtimeMode,
        liveMode: input.liveMode,
      }),
      approvalNever: input.policy.approvalPolicy === "never",
    });
    const entries = tainted.entries.map(({ op, origin, disposition }): CodeModeManifestEntry => ({
      op: op.op,
      tool: op.tool,
      access: op.access,
      ...(op.server === "onicode" ? {} : { server: op.server }),
      ...(origin === undefined ? {} : { origin }),
      disposition,
    }));
    const decided = {
      _tag: decisionTag(scriptDisposition(entries)),
      script,
      ...background,
      ...(tainted.taint === undefined ? {} : { taint: tainted.taint }),
      manifest,
      entries,
      inputDigest,
      codeSha256,
      manifestDigest: expansionDigest(ops),
    } satisfies BoundaryDecision;
    if (decided._tag === "Deny") return decided;
    const hooks = yield* scriptPushHooks(pushHooks, {
      manifest,
      threadId: input.threadId,
      fullAccess: input.fullAccess,
      policy: input.policy,
    }).pipe(Effect.result);
    if (hooks._tag === "Failure") return reject(hooks.failure);
    if (Object.keys(hooks.success).length === 0) return decided;
    return {
      ...decided,
      // agy shows hooks only on its own card, so they make it ask (canon 15).
      _tag: input.provider === "antigravity" && decided._tag === "Allow" ? "Ask" : decided._tag,
      pushHooksByCwd: mapHooks(hooks.success, (cwdHooks) => cwdHooks.named),
      pushDigests: mapHooks(hooks.success, (cwdHooks) => cwdHooks.digest),
    } satisfies BoundaryDecision;
  });

  const card = (decision: BoundaryDecision): OnicodeApprovalCard => {
    const script = decision.script;
    const shown = decision.entries.slice(0, CODE_MODE_CARD_MAX_ENTRIES);
    const truncated = decision.entries.length > shown.length;
    const summary =
      decision.entries.length === 0
        ? "Run a script that calls no Onicode tools."
        : [
            `Run a script that may call ${decision.entries.length} Onicode tool${decision.entries.length === 1 ? "" : "s"}:`,
            ...shown.map(summaryLine),
            ...(truncated ? [`- and ${decision.entries.length - shown.length} more`] : []),
          ].join("\n");
    const hooks = Object.entries(decision.pushHooksByCwd ?? {}).map(
      ([cwd, named]) =>
        `- ${cwd}: ${pushHooksQuestion(named, { ...named, cwd, digest: decision.pushDigests?.[cwd] ?? "" })}`,
    );
    const pushes = hooks.length === 0 ? "" : `\n\nIts pushes run these hooks:\n${hooks.join("\n")}`;
    const background = decision.background === true;
    const lines = [
      ...(decision.taint === undefined
        ? []
        : [
            `${TAINT_CARD_LINE}: reads ${decision.taint.sources.join(", ")}; publishes ${decision.taint.sinks.join(", ")}.`,
          ]),
      ...(background ? [BACKGROUND_CARD_LINE] : []),
    ];
    return {
      prompt: `${summary}${lines.map((line) => `\n${line}`).join("")}${pushes}\n\n${script}`,
      codeMode: {
        script,
        manifest: shown,
        ...(truncated ? { manifestTruncated: true } : {}),
        ...(background ? { background: true } : {}),
        ...(decision.taint === undefined ? {} : { taint: decision.taint }),
      },
      ...(decision.pushHooksByCwd === undefined ? {} : { pushHooksByCwd: decision.pushHooksByCwd }),
    };
  };

  return CodeModeBoundary.of({ decide, card });
});

/** Needs `CodeModePushHooks`, which needs only services below provider hydration. */
export const layer = Layer.effect(CodeModeBoundary, make).pipe(
  Layer.provide(CodeModeManifestAnalyser.layer),
);
