import {
  type CodeModeCard,
  type CodeModeDisposition,
  type CodeModeManifestEntry,
  type ExecId,
  OniError,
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
import * as Schema from "effect/Schema";

import { pushHooksQuestion } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import { canonicalJson, runCodeInputDigest, runCodeSha256, sha256Hex } from "./codeModeHash.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";
import { type CodeModeCwdPushHooks, CodeModePushHooks } from "./CodeModePushHooks.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import { CodeModeStateStore, type Hydration } from "./CodeModeStateStore.ts";
import {
  build,
  preparedAnalysis,
  scan,
  type StateBuild,
  type StateScan,
} from "./CodeModeStateTransform.ts";
import { NpmModuleResolver, type NpmResolution } from "./npm/NpmModuleResolver.ts";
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
const isOniError = Schema.is(OniError);

/** §2.4 steps 1–3 and 5 for one input: what it reads, what the VM runs, what a grant binds. */
export interface PreparedRun {
  readonly scan: StateScan;
  readonly hydration: Hydration;
  /** Absent when the script imports no package. */
  readonly resolution?: NpmResolution | undefined;
  readonly built: StateBuild;
  readonly inputDigest: string;
}

export interface BoundaryInput {
  readonly threadId: ThreadId;
  /** The entry's own preparation; the boundary prepares when absent. */
  readonly prepared?: PreparedRun | undefined;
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
  /** Absent only on a `Reject` that came before or during preparation. */
  readonly prepared?: PreparedRun | undefined;
  readonly from?: ExecId | undefined;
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
const manifestRows = (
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

/** The card's saved-state and package rows (§2.2), and the lines old clients read instead. */
const stateCardRows = (prepared: PreparedRun | undefined, from: ExecId | undefined) => {
  const values = prepared?.hydration.values ?? [];
  const declarations = prepared?.hydration.declarations ?? [];
  const packages = prepared?.resolution?.topLevel ?? [];
  const hydrated: CodeModeCard["hydrated"] =
    values.length === 0 && declarations.length === 0
      ? undefined
      : {
          ...(from === undefined ? {} : { from }),
          names: values.map((value) => value.name),
          declarations: declarations.map(({ name, execId }) => ({ name, execId })),
        };
  const lines = [
    ...(values.length === 0
      ? []
      : [
          `Uses saved values: ${values.map((value) => value.name).join(", ")}${from === undefined ? "" : ` (from exec ${from})`}`,
        ]),
    ...(declarations.length === 0
      ? []
      : [
          `Uses saved functions: ${declarations.map((entry) => `${entry.name} (exec ${entry.execId})`).join(", ")}`,
        ]),
    ...(packages.length === 0
      ? []
      : [`npm packages: ${packages.map((entry) => `${entry.name}@${entry.version}`).join(", ")}`]),
  ];
  return {
    hydrated,
    packages:
      packages.length === 0
        ? undefined
        : packages.map(({ name, version, integrity }) => ({ name, version, integrity })),
    lines,
  };
};

export class CodeModeBoundary extends Context.Service<
  CodeModeBoundary,
  {
    readonly decide: (input: BoundaryInput) => Effect.Effect<BoundaryDecision>;
    readonly card: (decision: BoundaryDecision) => OnicodeApprovalCard;
    /** Reads the saved state and the lock the input needs and builds what the VM runs. */
    readonly prepare: (
      threadId: ThreadId,
      input: RunCodeInput,
    ) => Effect.Effect<PreparedRun, OniError>;
  }
>()("onicode/codeMode/CodeModeBoundary") {}

const make = Effect.gen(function* () {
  const analyser = yield* CodeModeManifestAnalyser.CodeModeManifestAnalyser;
  const pushHooks = yield* CodeModePushHooks;
  const store = yield* CodeModeStateStore;
  const npm = yield* NpmModuleResolver;

  const prepare = Effect.fn("CodeMode.prepare")(function* (
    threadId: ThreadId,
    input: RunCodeInput,
  ) {
    const scanned = scan(input.code);
    if (isOniError(scanned)) return yield* scanned;
    const hydration = yield* store.hydrate({
      threadId,
      from: input.from,
      fresh: input.fresh,
      freeNames: scanned.freeNames,
      threadImports: scanned.threadImports.map((entry) => entry.imported),
    });
    const resolution =
      scanned.packages.length === 0
        ? undefined
        : yield* npm.resolve({ lock: hydration.lock, specifiers: scanned.packages });
    const built = build({
      code: input.code,
      hydratedNames: hydration.values.map((value) => value.name),
      declarations: hydration.declarations.map(({ name, execId, source }) => ({
        name,
        execId,
        source,
      })),
    });
    if (isOniError(built)) return yield* built;
    const inputDigest = runCodeInputDigest(input, {
      hydrated: [
        ...hydration.values.map((value) => ({
          name: value.name,
          kind: "value",
          sha: value.blobSha256,
        })),
        ...hydration.declarations.map((declaration) => ({
          name: declaration.name,
          kind: "declaration",
          sha: declaration.sourceSha256,
        })),
      ],
      packages: resolution?.packages ?? [],
    });
    return { scan: scanned, hydration, resolution, built, inputDigest } satisfies PreparedRun;
  });

  const decide = Effect.fn("CodeMode.decide")(function* (input: BoundaryInput) {
    const prepared =
      input.prepared === undefined
        ? yield* prepare(input.threadId, input.input).pipe(Effect.result)
        : ({ _tag: "Success", success: input.prepared } as const);
    const inputDigest =
      prepared._tag === "Success" ? prepared.success.inputDigest : runCodeInputDigest(input.input);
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
    if (prepared._tag === "Failure") return reject(prepared.failure);
    const analysed = yield* analyser
      .analyse(input.input.code, preparedAnalysis(prepared.success.built))
      .pipe(Effect.result);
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
      prepared: prepared.success,
      ...(input.input.from === undefined ? {} : { from: input.input.from }),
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
    const state = stateCardRows(decision.prepared, decision.from);
    const lines = [
      ...state.lines,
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
        ...(state.hydrated === undefined ? {} : { hydrated: state.hydrated }),
        ...(state.packages === undefined ? {} : { packages: state.packages }),
        ...(decision.taint === undefined ? {} : { taint: decision.taint }),
      },
      ...(decision.pushHooksByCwd === undefined ? {} : { pushHooksByCwd: decision.pushHooksByCwd }),
    };
  };

  return CodeModeBoundary.of({ decide, card, prepare });
});

/** Needs `CodeModePushHooks`, which needs only services below provider hydration. */
export const layer = Layer.effect(CodeModeBoundary, make).pipe(
  Layer.provide(CodeModeManifestAnalyser.layer),
);
