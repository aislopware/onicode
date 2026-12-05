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

import { CODE_MODE_OP_CATALOGUE } from "./codeModeCatalogue.ts";
import type { CodeModeProvider } from "./CodeModeContext.ts";
import { canonicalJson, runCodeInputDigest, runCodeSha256, sha256Hex } from "./codeModeHash.ts";
import * as CodeModeManifestAnalyser from "./CodeModeManifestAnalyser.ts";
import type { Manifest } from "./CodeModeManifestAnalyser.ts";
import type { OpMeta } from "./CodeModeRegistry.ts";
import {
  type ClaudeRules,
  directCallDisposition,
  scriptDisposition,
} from "./directCallDisposition.ts";

export const CODE_MODE_CARD_MAX_ENTRIES = 200;
/** 3.0 is read-only; 3.1 turns writes on. Read by the boundary's callers, never by the policy. */
export const CODE_MODE_WRITES_ENABLED = false;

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
  readonly error?: OniError | undefined;
}

const byOp = new Map(CODE_MODE_OP_CATALOGUE.map((op) => [op.op, op]));

/**
 * One row per op the script may call: each exact call in the catalogue, and every catalogued op
 * under each `wild` namespace. `mcp`-rooted entries are step 4's.
 */
export const expandManifest = (
  manifest: Pick<Manifest, "calls" | "wild">,
  _threadId: ThreadId,
): Effect.Effect<ReadonlyArray<OpMeta>, OniError> =>
  Effect.sync(() => {
    const names = new Set<string>();
    for (const call of manifest.calls) if (byOp.has(call)) names.add(call);
    for (const wild of manifest.wild) {
      for (const op of CODE_MODE_OP_CATALOGUE) {
        if (op.op === wild || op.op.startsWith(`${wild}.`)) names.add(op.op);
      }
    }
    return [...names].toSorted().map((name) => byOp.get(name)!);
  });

/** sha256 of the sorted, unique op names of the expansion: a tool that appears later changes it. */
export const expansionDigest = (ops: ReadonlyArray<Pick<OpMeta, "op">>) =>
  sha256Hex(canonicalJson([...new Set(ops.map((op) => op.op))].toSorted()));

const decisionTag = (disposition: CodeModeDisposition) =>
  disposition === "allow" ? "Allow" : disposition === "ask" ? "Ask" : "Deny";

const summaryLine = (entry: CodeModeManifestEntry) =>
  `- ${entry.op} (${entry.access}${entry.disposition === "allow" ? "" : `, ${entry.disposition}`})`;

export class CodeModeBoundary extends Context.Service<
  CodeModeBoundary,
  {
    readonly decide: (input: BoundaryInput) => Effect.Effect<BoundaryDecision>;
    readonly card: (decision: BoundaryDecision) => OnicodeApprovalCard;
  }
>()("onicode/codeMode/CodeModeBoundary") {}

const make = Effect.gen(function* () {
  const analyser = yield* CodeModeManifestAnalyser.CodeModeManifestAnalyser;

  const decide = Effect.fn("CodeMode.decide")(function* (input: BoundaryInput) {
    const inputDigest = runCodeInputDigest(input.input);
    const codeSha256 = runCodeSha256(input.input);
    const script = input.input.code;
    const reject = (error: OniError): BoundaryDecision => ({
      _tag: "Reject",
      script,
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
    const entries = ops.map((op): CodeModeManifestEntry => ({
      op: op.op,
      tool: op.tool,
      access: op.access,
      ...(op.server === "onicode" ? {} : { server: op.server }),
      disposition: directCallDisposition({
        caller: "code",
        provider: input.provider,
        policy: input.policy,
        liveMode: input.liveMode,
        rules: input.rules,
        writesEnabled: input.writesEnabled,
        op,
        ...(acpBase === undefined ? {} : { acpBase }),
      }),
    }));
    return {
      _tag: decisionTag(scriptDisposition(entries)),
      script,
      manifest,
      entries,
      inputDigest,
      codeSha256,
      manifestDigest: expansionDigest(ops),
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
    return {
      prompt: `${summary}\n\n${script}`,
      codeMode: {
        script,
        manifest: shown,
        ...(truncated ? { manifestTruncated: true } : {}),
      },
      ...(decision.pushHooksByCwd === undefined ? {} : { pushHooksByCwd: decision.pushHooksByCwd }),
    };
  };

  return CodeModeBoundary.of({ decide, card });
});

export const layer = Layer.effect(CodeModeBoundary, make).pipe(
  Layer.provide(CodeModeManifestAnalyser.layer),
);
