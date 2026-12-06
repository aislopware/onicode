import {
  type CodeModeCard,
  type CodeModeDisposition,
  type CodeModeManifestEntry,
  ExecId,
  oniError,
  OniError,
  type ProviderApprovalOption,
  type ProviderApprovalPushHooks,
  type RunCodeInput,
  type ThreadId,
} from "@onicode/contracts";
import { acpClientExecuteDisposition } from "@onicode/provider-acp/server/clientPolicy";
import type { OnicodeApprovalCard } from "@onicode/provider-acp/server/adapter";
import type { ProviderAdapterV2RuntimePolicy } from "@onicode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { pushHooksQuestion } from "../mcp/toolkits/pullRequests/pushTarget.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import { canonicalJson, runCodeInputDigest, runCodeSha256, sha256Hex } from "./codeModeHash.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import { type Manifest, manifestDigest as analysedDigest } from "./CodeModeManifestAnalyser.ts";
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
  isFetchOp,
  isTaintSink,
  isTaintSource,
  publishesClass,
  type TaintSummary,
  taintUnrestricted,
} from "./taint.ts";
import * as HubExecControl from "./HubExecControl.ts";
import { EXEC_READ_OPS } from "./ops/execOps.ts";
import { CodeModeServerAllows } from "./upstream/CodeModeServerAllows.ts";
import { UpstreamMcpPool } from "./upstream/UpstreamMcpPool.ts";
import {
  isUpstreamName,
  parseUpstreamOp,
  upstreamListingError,
  upstreamOpMeta,
  upstreamOpMetas,
  upstreamServerOf,
} from "./upstream/upstreamOps.ts";

export const CODE_MODE_CARD_MAX_ENTRIES = 200;
/** Read by the boundary's callers, never by the policy. */
export const CODE_MODE_WRITES_ENABLED = true;
/** The card line old clients show for a `background: true` run. */
export const BACKGROUND_CARD_LINE = "Runs in the background for up to 6 h after this turn.";
const TAINT_CARD_LINE = "Reads untrusted content, then publishes";
/** Canon 38: listing every server a script names, before the card, in all. */
const UPSTREAM_WARM_BUDGET = Duration.seconds(15);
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
  /** The thread's provider driver, for metrics; tier 2 has no `provider` of its own. */
  readonly driverKind?: string | undefined;
  readonly input: RunCodeInput;
  readonly policy: Pick<
    ProviderAdapterV2RuntimePolicy,
    "runtimeMode" | "interactionMode" | "approvalPolicy" | "sandboxPolicy" | "cwd" | "workspace"
  >;
  readonly liveMode: string;
  /** The provider's own rules; the boundary adds the thread's server allows (canon 45). */
  readonly rules: ClaudeRules | "unreadable" | "none";
  /** Claude reports that only managed settings apply: code mode adds no allow of its own. */
  readonly managedOnly?: boolean | undefined;
  readonly writesEnabled: boolean;
  /** False for a second decision on the same call, as Claude's `canUseTool` after its hook. */
  readonly countDisposition?: boolean | undefined;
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
  /** The expansion the entries were decided over; never on the wire. */
  readonly ops?: ReadonlyArray<OpMeta> | undefined;
  /** "Allow <servers> in this thread" leaves the script nothing to ask (canon 45). */
  readonly offerServers?: ReadonlyArray<string> | undefined;
}

/** The manifest with upstream `wild` entries replaced by the ops they reach, and those ops. */
export interface Expansion {
  readonly manifest: Manifest;
  readonly ops: ReadonlyArray<OpMeta>;
}

/**
 * §4.3: the hooks the script's pushes would run, by cwd, where `pull_request_create` would ask
 * about them. A head that is not a constant, or does not resolve, fails `push_target_unresolved`.
 */
export const scriptPushHooks = Effect.fnUntraced(function* (
  pushHooks: CodeModePushHooks["Service"],
  input: {
    readonly manifest: Pick<Manifest, "pushHeads">;
    readonly threadId: ThreadId;
  },
) {
  if (input.manifest.pushHeads.length === 0) return {};
  if (yield* pushHooks.runUnasked(input.threadId)) return {};
  const targets = yield* pushHooks.resolveTargets(input.manifest, input.threadId);
  return yield* pushHooks.read(targets);
});

const mapHooks = <A>(
  hooks: Readonly<Record<string, CodeModeCwdPushHooks>>,
  f: (hooks: CodeModeCwdPushHooks) => A,
) => Object.fromEntries(Object.entries(hooks).map(([cwd, value]) => [cwd, f(value)]));

const byOp = new Map(CODE_MODE_OP_CATALOGUE.map((op) => [op.op, op]));

/**
 * One row per catalogued op the script may call: each exact call, and every op under each `wild`
 * namespace. `mcp`-rooted names are per thread and expanded from the thread's tool lists.
 */
const staticOps = (manifest: Pick<Manifest, "calls" | "wild" | "fetches">) => {
  const names = new Set<string>();
  for (const call of manifest.calls) if (byOp.has(call)) names.add(call);
  for (const fetch of manifest.fetches) names.add(fetch.op);
  for (const wild of manifest.wild) {
    for (const op of CODE_MODE_OP_CATALOGUE) {
      if (op.op === wild || op.op.startsWith(`${wild}.`)) names.add(op.op);
    }
  }
  return [...names].map((name) => byOp.get(name)!);
};

const byName = (a: Pick<OpMeta, "op">, b: Pick<OpMeta, "op">) =>
  a.op < b.op ? -1 : a.op > b.op ? 1 : 0;

const manifestRejected = (why: string) =>
  oniError("invalid_arguments", `The script cannot be approved: ${why}`, {
    reason: "manifest_rejected",
    tool: "run_code",
    data: { why },
  });

const reachedByWild = (manifest: Pick<Manifest, "wild">, op: string) =>
  manifest.wild.some((wild) => op === wild || op.startsWith(`${wild}.`));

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
    const origins = new Set(sites.map((site) => site.origin));
    if (reachedByWild(manifest, op.op) || origins.size === 0) origins.add(undefined);
    return [...origins].map((origin) => (origin === undefined ? { op } : { op, origin }));
  });

/**
 * The script's §2.5 static sources and sinks over its settled expansion, whatever the mode: a
 * background exec's live re-check applies the rule to these.
 */
export const scriptTaint = (
  manifest: Pick<Manifest, "wild" | "fetches">,
  ops: ReadonlyArray<OpMeta>,
) => {
  const rows = manifestRows(manifest, ops);
  return {
    readsUntrusted: rows.some(isTaintSource),
    sinks: new Set(rows.filter(isTaintSink).map((row) => row.op.op)),
  };
};

/** sha256 of the sorted, unique op names of the expansion: a tool that appears later changes it. */
export const expansionDigest = (ops: ReadonlyArray<Pick<OpMeta, "op">>) =>
  sha256Hex(canonicalJson([...new Set(ops.map((op) => op.op))].toSorted()));

const decisionTag = (disposition: CodeModeDisposition) =>
  disposition === "allow" ? "Allow" : disposition === "ask" ? "Ask" : "Deny";

/** An upstream entry reads as `<server>/<tool>`, the names the user configured. */
const entryName = (entry: CodeModeManifestEntry) =>
  entry.op.startsWith("mcp.") && entry.server !== undefined
    ? `${entry.server}/${entry.tool}`
    : entry.op;

const summaryLine = (entry: CodeModeManifestEntry) =>
  `- ${entryName(entry)}${isFetchOp(entry.op) ? ` ${entry.origin ?? "any origin"}` : ""} (${entry.access}${entry.disposition === "allow" ? "" : `, ${entry.disposition}`})`;

/** The card's saved-state and package rows (§2.2), and the lines old clients read instead. */
const stateCardRows = (prepared: PreparedRun | undefined, from: ExecId | undefined) => {
  const values = prepared?.hydration.values ?? [];
  const declarations = prepared?.hydration.declarations ?? [];
  const packages = prepared?.resolution?.topLevel ?? [];
  const fromOrdinal = from === undefined ? undefined : prepared?.hydration.fromOrdinal;
  const hydrated: CodeModeCard["hydrated"] =
    values.length === 0 && declarations.length === 0
      ? undefined
      : {
          ...(from === undefined ? {} : { from }),
          ...(fromOrdinal === undefined ? {} : { fromOrdinal }),
          names: values.map((value) => value.name),
          declarations: declarations.map(({ name, execId }) => ({ name, execId })),
        };
  const lines = [
    ...(values.length === 0
      ? []
      : [
          `Uses saved values: ${values.map((value) => value.name).join(", ")}${from === undefined ? "" : ` (from ${fromOrdinal === undefined ? "" : `script #${fromOrdinal}, `}exec ${from})`}`,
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

/** Each row's disposition under the thread's rules and server allows, then the taint rule (§2.5). */
const judge = (
  input: BoundaryInput,
  manifest: Manifest,
  ops: ReadonlyArray<OpMeta>,
  allowed: ReadonlyArray<string>,
) => {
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
      serverAllows: allowed,
      managedOnly: input.managedOnly,
      writesEnabled: input.writesEnabled,
      op,
      ...(origin === undefined ? {} : { origin }),
      ...(acpBase === undefined ? {} : { acpBase }),
    }),
  }));
  return applyTaint({
    entries: rows,
    unrestricted: taintUnrestricted({
      provider: input.provider,
      runtimeMode: input.policy.runtimeMode,
      liveMode: input.liveMode,
    }),
    approvalNever: input.policy.approvalPolicy === "never",
  });
};

/**
 * Canon 45: the script's upstream servers not yet allowed in the thread, when allowing them would
 * leave nothing to ask once the taint rule has run; else none. Never on Claude under `managedOnly`.
 */
const serverAllowOffer = (
  input: BoundaryInput,
  manifest: Manifest,
  ops: ReadonlyArray<OpMeta>,
  allowed: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  if (input.provider === "claude" && input.managedOnly === true) return [];
  const servers = [
    ...new Set(
      ops.flatMap((op) => {
        const parsed = op.server === "upstream" ? parseUpstreamOp(op.op) : undefined;
        return parsed === undefined || allowed.includes(parsed.server) ? [] : [parsed.server];
      }),
    ),
  ].toSorted();
  if (servers.length === 0) return [];
  const after = judge(input, manifest, ops, [...allowed, ...servers]);
  return after.entries.every((entry) => entry.disposition === "allow") ? servers : [];
};

/** In English for older clients; newer ones name the card's `offerServers` themselves. */
const serverAllowOption = (servers: ReadonlyArray<string>): ProviderApprovalOption => ({
  decision: "acceptForSession",
  label: `Allow ${servers.join(", ")} in this thread`,
});

const DISPOSITION_OF = {
  Allow: "allow",
  Ask: "ask",
  Deny: "deny",
  Reject: "reject",
} as const satisfies Record<BoundaryDecision["_tag"], string>;

const metricProvider = (input: Pick<BoundaryInput, "provider" | "driverKind">) =>
  FeatureMetrics.providerKind(
    input.driverKind ??
      (input.provider === "claude"
        ? "claudeAgent"
        : input.provider === "antigravity"
          ? "antigravity"
          : undefined),
  );

export class CodeModeBoundary extends Context.Service<
  CodeModeBoundary,
  {
    readonly decide: (input: BoundaryInput) => Effect.Effect<BoundaryDecision>;
    readonly card: (decision: BoundaryDecision) => OnicodeApprovalCard;
    /**
     * The ops a manifest reaches, warming the thread's upstream tool lists first; run entry uses
     * it to check a grant against what its card showed.
     */
    readonly expand: (threadId: ThreadId, manifest: Manifest) => Effect.Effect<Expansion, OniError>;
    /** The person chose "Allow <servers> in this thread" on the card of `decision`. */
    readonly allowServers: (threadId: ThreadId, decision: BoundaryDecision) => Effect.Effect<void>;
    /** Reads the saved state and the lock the input needs and builds what the VM runs. */
    readonly prepare: (
      threadId: ThreadId,
      input: RunCodeInput,
    ) => Effect.Effect<PreparedRun, OniError>;
  }
>()("onicode/codeMode/CodeModeBoundary") {}

const make = Effect.gen(function* () {
  const analyser = yield* CodeModeManifestAnalyser.CodeModeManifestAnalyser;
  const hub = yield* HubExecControl.HubExecControl;
  const pushHooks = yield* CodeModePushHooks;
  const store = yield* CodeModeStateStore;
  const npm = yield* NpmModuleResolver;
  const pool = yield* Effect.serviceOption(UpstreamMcpPool);
  const serverAllows = yield* Effect.serviceOption(CodeModeServerAllows);

  /**
   * Canon 38: lists every server the script names (every routed server for a bare `mcp` wild),
   * joining an in-flight prime, so the expansion sees current tools. A literal call the list lacks
   * re-lists once when this warm was served a cached list, since the tool may be new.
   */
  const warmUpstream = Effect.fnUntraced(
    function* (threadId: ThreadId, calls: ReadonlyArray<string>, wild: ReadonlyArray<string>) {
      if (Option.isNone(pool)) {
        return yield* manifestRejected("this thread has no MCP servers for scripts.");
      }
      const upstream = pool.value;
      const routed = new Set(yield* upstream.serversForThread(threadId));
      const servers = new Set<string>();
      for (const name of [...calls, ...wild]) {
        const server = upstreamServerOf(name);
        if (server === undefined) {
          for (const each of routed) servers.add(each);
        } else if (routed.has(server)) {
          servers.add(server);
        } else {
          return yield* manifestRejected(`${server} is not an MCP server of this thread.`);
        }
      }
      const before = upstream.listed(threadId);
      const fresh = new Set<string>();
      const listTools = (server: string, options?: { readonly refresh: true }) =>
        upstream.tools(threadId, server, options).pipe(
          Effect.mapError((error) => upstreamListingError(server, error)),
          Effect.tap((tools) =>
            Effect.sync(() => {
              if (before.get(server)?.tools !== tools) fresh.add(server);
            }),
          ),
        );
      yield* Effect.forEach(servers, (server) => listTools(server), {
        concurrency: "unbounded",
        discard: true,
      });
      for (const call of calls) {
        const parsed = parseUpstreamOp(call);
        if (parsed === undefined) {
          return yield* manifestRejected(`${call} is not a tool; call mcp.<server>.<tool>().`);
        }
        if (upstreamOpMeta(upstream.listed(threadId), call) !== undefined) continue;
        if (!fresh.has(parsed.server)) yield* listTools(parsed.server, { refresh: true });
        if (upstreamOpMeta(upstream.listed(threadId), call) === undefined) {
          return yield* manifestRejected(`${parsed.server} has no tool ${parsed.tool}.`);
        }
      }
      return upstream.listed(threadId);
    },
    Effect.timeoutOrElse({
      duration: UPSTREAM_WARM_BUDGET,
      orElse: () =>
        Effect.fail(
          oniError("unavailable", "The script's MCP servers did not list their tools in time.", {
            reason: "upstream_timeout",
            tool: "run_code",
          }),
        ),
    }),
  );

  /**
   * Each op's taint in this script (§2.5). An exec read is a source unless every exec its call
   * sites name ended clean (a running exec may still read untrusted content, a forgotten one is
   * unknown); a UI write with `sinkArgs` is no sink when every call site passes constant data.
   */
  const settleTaint = Effect.fnUntraced(function* (
    threadId: ThreadId,
    manifest: Manifest,
    ops: ReadonlyArray<OpMeta>,
  ) {
    const clean = new Set<string>();
    for (const op of ops) {
      if (!EXEC_READ_OPS.has(op.op) || reachedByWild(manifest, op.op)) continue;
      const ids = manifest.execReads.filter((site) => site.op === op.op).map((site) => site.execId);
      if (ids.length === 0 || ids.includes(undefined)) continue;
      const taints = yield* Effect.forEach(ids, (execId) =>
        hub.taintOf(threadId, ExecId.make(execId!)),
      );
      if (taints.every((taint) => taint === "clean")) clean.add(op.op);
    }
    return ops.map((op): OpMeta => {
      if (clean.has(op.op)) return { ...op, taint: "none" };
      if (
        op.sinkArgs !== undefined &&
        publishesClass(op.taint) &&
        !reachedByWild(manifest, op.op) &&
        !manifest.dataSinks.includes(op.op)
      ) {
        return { ...op, taint: op.taint === "both" ? "source" : "none" };
      }
      return op;
    });
  });

  /** Upstream `wild` entries become the ops they reach, in `calls`, so a grant names each one. */
  const expand = Effect.fn("CodeMode.expand")(function* (threadId: ThreadId, manifest: Manifest) {
    const upstreamCalls = manifest.calls.filter(isUpstreamName);
    const upstreamWild = manifest.wild.filter(isUpstreamName);
    const local = staticOps(manifest);
    if (upstreamCalls.length === 0 && upstreamWild.length === 0) {
      return {
        manifest,
        ops: yield* settleTaint(threadId, manifest, local.toSorted(byName)),
      } satisfies Expansion;
    }
    const listed = yield* warmUpstream(threadId, upstreamCalls, upstreamWild);
    const thread = upstreamOpMetas(listed);
    const reached = new Map<string, OpMeta>();
    for (const call of upstreamCalls) {
      const meta = upstreamOpMeta(listed, call);
      if (meta !== undefined) reached.set(meta.op, meta);
    }
    for (const wild of upstreamWild) {
      for (const meta of thread) {
        if (meta.op === wild || meta.op.startsWith(`${wild}.`)) reached.set(meta.op, meta);
      }
    }
    const calls = [
      ...new Set([...manifest.calls.filter((call) => !isUpstreamName(call)), ...reached.keys()]),
    ].toSorted();
    const wild = manifest.wild.filter((entry) => !isUpstreamName(entry));
    const expanded = { ...manifest, calls, wild, digest: analysedDigest(calls, wild) };
    return {
      manifest: expanded,
      ops: yield* settleTaint(threadId, expanded, [...local, ...reached.values()].toSorted(byName)),
    } satisfies Expansion;
  });

  const allowServers = Effect.fn("CodeMode.allowServers")(function* (
    threadId: ThreadId,
    decision: BoundaryDecision,
  ) {
    const servers = decision.offerServers ?? [];
    if (servers.length === 0 || Option.isNone(serverAllows)) return;
    // The script itself runs on the card's approval; a lost allow only means the next one asks.
    yield* serverAllows.value
      .add(threadId, servers)
      .pipe(
        Effect.catch((error) =>
          Effect.logError(`code mode could not save a server allow: ${error._tag}`, { error }),
        ),
      );
  });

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

  const decide = Effect.fn("CodeMode.decide")(
    function* (input: BoundaryInput) {
      const prepared =
        input.prepared === undefined
          ? yield* prepare(input.threadId, input.input).pipe(Effect.result)
          : ({ _tag: "Success", success: input.prepared } as const);
      const inputDigest =
        prepared._tag === "Success"
          ? prepared.success.inputDigest
          : runCodeInputDigest(input.input);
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
      const expanded = yield* expand(input.threadId, analysed.success).pipe(Effect.result);
      if (expanded._tag === "Failure") return reject(expanded.failure);
      const { manifest, ops } = expanded.success;
      const allowed =
        Option.isSome(serverAllows) && ops.some((op) => op.server === "upstream")
          ? yield* serverAllows.value.list(input.threadId)
          : [];
      const judged = judge(input, manifest, ops, allowed);
      const entries = judged.entries.map(({ op, origin, disposition }): CodeModeManifestEntry => {
        const upstream = op.server === "upstream" ? parseUpstreamOp(op.op) : undefined;
        return {
          op: op.op,
          tool: op.tool,
          access: op.access,
          // An upstream entry names the user's own server, as the card lists it.
          ...(upstream !== undefined
            ? { server: upstream.server }
            : op.server === "onicode"
              ? {}
              : { server: op.server }),
          ...(origin === undefined ? {} : { origin }),
          disposition,
        };
      });
      const tag = decisionTag(scriptDisposition(entries));
      const offerServers = tag === "Ask" ? serverAllowOffer(input, manifest, ops, allowed) : [];
      const decided = {
        _tag: tag,
        script,
        ...background,
        ...(judged.taint === undefined ? {} : { taint: judged.taint }),
        manifest,
        entries,
        inputDigest,
        codeSha256,
        manifestDigest: expansionDigest(ops),
        prepared: prepared.success,
        ...(input.input.from === undefined ? {} : { from: input.input.from }),
        ops,
        ...(offerServers.length === 0 ? {} : { offerServers }),
      } satisfies BoundaryDecision;
      if (decided._tag === "Deny") return decided;
      const hooks = yield* scriptPushHooks(pushHooks, {
        manifest,
        threadId: input.threadId,
      }).pipe(Effect.result);
      if (hooks._tag === "Failure") return reject(hooks.failure);
      if (Object.keys(hooks.success).length === 0) return decided;
      return {
        ...decided,
        // agy and tier 2 show hooks only on a card, so they make it ask (canon 15).
        _tag: input.provider !== "claude" && decided._tag === "Allow" ? "Ask" : decided._tag,
        pushHooksByCwd: mapHooks(hooks.success, (cwdHooks) => cwdHooks.named),
        pushDigests: mapHooks(hooks.success, (cwdHooks) => cwdHooks.digest),
      } satisfies BoundaryDecision;
    },
    (effect, input) =>
      Effect.tap(effect, (decision) =>
        input.countDisposition === false
          ? Effect.void
          : FeatureMetrics.count(FeatureMetrics.codeModeDispositions, {
              provider: metricProvider(input),
              runtimeMode: input.policy.runtimeMode,
              disposition: DISPOSITION_OF[decision._tag],
            }),
      ),
  );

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
        ...(decision.offerServers === undefined ? {} : { offerServers: decision.offerServers }),
      },
      ...(decision.pushHooksByCwd === undefined ? {} : { pushHooksByCwd: decision.pushHooksByCwd }),
      ...(decision.offerServers === undefined
        ? {}
        : { extraOptions: [serverAllowOption(decision.offerServers)] }),
    };
  };

  return CodeModeBoundary.of({ decide, card, prepare, expand, allowServers });
});

/** Needs `CodeModePushHooks`, which needs only services below provider hydration. */
export const layer = Layer.effect(CodeModeBoundary, make).pipe(
  Layer.provide(CodeModeManifestAnalyser.layer),
);
