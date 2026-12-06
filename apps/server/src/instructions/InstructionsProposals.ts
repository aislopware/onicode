// @effect-diagnostics nodeBuiltinImport:off - a card key only needs to be unique.
import * as NodeCrypto from "node:crypto";

import {
  type AgentInstructionsScope,
  INSTRUCTIONS_WARN_BYTES,
  InstructionsError,
  type InstructionsProposalCard,
  type ProviderApprovalDecision,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import { structuredPatch } from "diff";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { HubApprovalRegistry } from "../codeMode/HubApprovalRegistry.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { InstructionsService } from "./InstructionsService.ts";

/** Old clients show `prompt` alone; approval cards stay under this size. */
const PROMPT_MAX_CHARS = 4_000;
const PATCH_MAX_CHARS = 64_000;
/** A human may be away; the card waits as long as a script may wait on one. */
const PROPOSAL_TIMEOUT = Duration.minutes(60);

export type InstructionsProposalStatus =
  | "approved"
  | "declined"
  | "expired"
  | "conflict"
  | "unchanged";

export interface InstructionsProposalResult {
  readonly status: InstructionsProposalStatus;
  /** Size of the scope's text once the answer applied. */
  readonly bytes: number;
  readonly oversized: boolean;
}

interface InstructionsPatch {
  readonly patch: string;
  readonly truncated: boolean;
  readonly addedLines: number;
  readonly removedLines: number;
}

/** Hunks only, so a card shows lines, not file names. */
const instructionsPatch = (before: string, after: string): InstructionsPatch => {
  const ensureNewline = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);
  const { hunks } = structuredPatch("", "", ensureNewline(before), ensureNewline(after), "", "", {
    context: 3,
  });
  let addedLines = 0;
  let removedLines = 0;
  const lines: Array<string> = [];
  for (const hunk of hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) addedLines += 1;
      else if (line.startsWith("-")) removedLines += 1;
      lines.push(line);
    }
  }
  const patch = lines.join("\n");
  return patch.length <= PATCH_MAX_CHARS
    ? { patch, truncated: false, addedLines, removedLines }
    : { patch: patch.slice(0, PATCH_MAX_CHARS), truncated: true, addedLines, removedLines };
};

const scopeLabel = (scope: AgentInstructionsScope, projectTitle: string | undefined) =>
  scope.type === "environment"
    ? "your instructions for every project here"
    : `your instructions for ${projectTitle ?? "this project"}`;

/** The plain-text card old clients render: question, reason, then as much diff as fits. */
const proposalPrompt = (input: {
  readonly scope: AgentInstructionsScope;
  readonly projectTitle: string | undefined;
  readonly reason: string | undefined;
  readonly patch: InstructionsPatch;
}): string => {
  const head = [
    `The agent asks to change ${scopeLabel(input.scope, input.projectTitle)} (+${input.patch.addedLines} −${input.patch.removedLines} lines). Approve to save it as written.`,
    ...(input.reason === undefined || input.reason.trim() === "" ? [] : [input.reason.trim()]),
  ].join("\n\n");
  const room = PROMPT_MAX_CHARS - head.length - 80;
  const diff =
    input.patch.patch.length <= room && !input.patch.truncated
      ? input.patch.patch
      : `${input.patch.patch.slice(0, Math.max(0, room))}\n… (open Settings → Instructions to see the rest)`;
  return `${head}\n\n${diff}`;
};

export class InstructionsProposals extends Context.Service<
  InstructionsProposals,
  {
    /**
     * Asks the user, on a card in `threadId`, to replace a scope's instructions with `text`. Only an
     * approval writes; the save is the user's, never the agent's.
     */
    readonly propose: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scope: AgentInstructionsScope;
      readonly text: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<InstructionsProposalResult, InstructionsError>;
  }
>()("onicode/instructions/InstructionsProposals") {}

const make = Effect.gen(function* () {
  const instructions = yield* InstructionsService;
  const cards = yield* HubApprovalRegistry;
  const projects = yield* ProjectStore.ProjectStoreV2;

  const proposeOnce = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scope: AgentInstructionsScope;
    readonly text: string;
    readonly reason?: string | undefined;
  }) {
    const read = yield* instructions.read(
      input.scope.type === "project" ? { projectId: input.scope.projectId } : {},
    );
    const current = input.scope.type === "environment" ? read.environment : read.project;
    if (current === undefined) {
      return yield* new InstructionsError({
        reason: "project_not_found",
        message: "The project was not found.",
      });
    }
    const proposed = input.text.trim() === "" ? "" : input.text.replace(/\s+$/u, "");
    if (proposed === current.text) {
      return {
        status: "unchanged" as const,
        bytes: current.bytes,
        oversized: current.bytes > INSTRUCTIONS_WARN_BYTES,
      };
    }
    const projectTitle =
      input.scope.type === "project"
        ? Option.getOrUndefined(
            yield* projects.get(input.scope.projectId).pipe(Effect.orElseSucceed(Option.none)),
          )?.title
        : undefined;
    const patch = instructionsPatch(current.text, proposed);
    const card: InstructionsProposalCard = {
      scope: input.scope.type,
      ...(projectTitle === undefined ? {} : { projectTitle }),
      patch: patch.patch,
      ...(patch.truncated ? { patchTruncated: true as const } : {}),
      addedLines: patch.addedLines,
      removedLines: patch.removedLines,
      ...(input.reason === undefined || input.reason.trim() === ""
        ? {}
        : { reason: input.reason.trim() }),
    };
    const counted = (
      outcome: FeatureMetrics.FeatureAttributes<
        typeof FeatureMetrics.instructionsProposals.attributes
      >["outcome"],
    ) => FeatureMetrics.count(FeatureMetrics.instructionsProposals, { outcome });
    yield* counted("asked");
    const decision: ProviderApprovalDecision = yield* cards
      .confirm({
        threadId: input.threadId,
        runId: input.runId,
        key: `instructions:${NodeCrypto.randomUUID()}`,
        appName: "Onicode",
        prompt: proposalPrompt({
          scope: input.scope,
          projectTitle,
          reason: input.reason,
          patch,
        }),
        instructionsProposal: card,
        timeout: PROPOSAL_TIMEOUT,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new InstructionsError({
              reason: "store_failed",
              message: "Onicode could not show the proposal to the user.",
              cause,
            }),
        ),
      );
    const unchanged = (status: InstructionsProposalStatus) => ({
      status,
      bytes: current.bytes,
      oversized: current.bytes > INSTRUCTIONS_WARN_BYTES,
    });
    yield* Effect.annotateCurrentSpan({
      "instructions.proposal.added_lines": patch.addedLines,
      "instructions.proposal.removed_lines": patch.removedLines,
      "instructions.proposal.accepted": decision === "accept",
    });
    if (decision !== "accept") {
      const status = decision === "decline" ? "declined" : "expired";
      yield* counted(status);
      return unchanged(status);
    }
    const result = yield* instructions
      .write({ scope: input.scope, text: proposed, expectedUpdatedAt: current.updatedAt })
      .pipe(
        Effect.map((written) => ({
          status: "approved" as const,
          bytes: written.entry.bytes,
          oversized: written.oversized,
        })),
        Effect.catchIf(
          (error) => error.reason === "conflict",
          () => Effect.succeed(unchanged("conflict")),
        ),
      );
    if (result.status !== "unchanged") yield* counted(result.status);
    return result;
  });

  const propose = Effect.fn("InstructionsProposals.propose")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scope: AgentInstructionsScope;
    readonly text: string;
    readonly reason?: string | undefined;
  }) {
    return yield* proposeOnce(input).pipe(
      Effect.tapError((error) =>
        Effect.all([
          FeatureMetrics.count(FeatureMetrics.instructionsProposals, { outcome: "failed" }),
          error.reason === "project_not_found"
            ? Effect.void
            : Effect.logError(`${error._tag}: an instructions proposal failed`, { error }),
        ]),
      ),
    );
  });

  return InstructionsProposals.of({ propose });
});

export const layer = Layer.effect(InstructionsProposals, make);
