// oxlint-disable effecttsgo/node-builtin-import -- a card key only needs to be unique.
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
import { applyPatch, structuredPatch } from "diff";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { HubApprovalRegistry } from "../codeMode/HubApprovalRegistry.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProfileSyncService from "../profileSync/ProfileSyncService.ts";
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

const ensureNewline = (text: string) => (text === "" || text.endsWith("\n") ? text : `${text}\n`);

const lineDiff = (before: string, after: string) =>
  structuredPatch("", "", ensureNewline(before), ensureNewline(after), "", "", { context: 3 });

/**
 * The approved change applied to text that moved since the card opened, or undefined when its
 * lines no longer match. An appended paragraph always applies.
 */
const rebasedText = (input: {
  readonly before: string;
  readonly proposed: string;
  readonly latest: string;
}): string | undefined => {
  const applied = applyPatch(ensureNewline(input.latest), lineDiff(input.before, input.proposed));
  return applied === false ? undefined : applied.replace(/\s+$/u, "");
};

/** Hunks only, so a card shows lines, not file names. */
const instructionsPatch = (before: string, after: string): InstructionsPatch => {
  const { hunks } = lineDiff(before, after);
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

const scopeLabel = (
  scope: AgentInstructionsScope,
  projectTitle: string | undefined,
  environmentLabel: string | undefined,
  syncedScope?: "shared" | "repo",
) => {
  if (syncedScope === "shared") {
    return "your shared instructions (applies to all your synced machines)";
  }
  if (syncedScope === "repo") {
    return `your shared repository instructions for ${projectTitle ?? "this project"} (applies to all your synced machines)`;
  }
  const where = environmentLabel === undefined ? "here" : `on ${environmentLabel}`;
  if (scope.type === "environment") return `your instructions for every project ${where}`;
  return environmentLabel === undefined
    ? `your instructions for ${projectTitle ?? "this project"}`
    : `your instructions for ${projectTitle ?? "this project"} ${where}`;
};

/** The plain-text card old clients render: question, reason, then as much diff as fits. */
const proposalPrompt = (input: {
  readonly scope: AgentInstructionsScope;
  readonly syncedScope?: "shared" | "repo" | undefined;
  readonly projectTitle: string | undefined;
  readonly environmentLabel: string | undefined;
  readonly reason: string | undefined;
  readonly patch: InstructionsPatch;
}): string => {
  const head = [
    `The agent asks to change ${scopeLabel(input.scope, input.projectTitle, input.environmentLabel, input.syncedScope)} (+${input.patch.addedLines} −${input.patch.removedLines} lines). Approve to save it as written.`,
    ...(input.reason === undefined || input.reason.trim() === "" ? [] : [input.reason.trim()]),
  ].join("\n\n");
  const room = PROMPT_MAX_CHARS - head.length - 80;
  const diff =
    input.patch.patch.length <= room && !input.patch.truncated
      ? input.patch.patch
      : `${input.patch.patch.slice(0, Math.max(0, room))}\n… (open Settings → Instructions to see the rest)`;
  return `${head}\n\n${diff}`;
};

export interface InstructionsProposalSnapshot {
  readonly text: string;
  readonly updatedAt: string | null;
  readonly bytes: number;
  readonly warnBytes?: number | undefined;
  readonly projectTitle?: string | undefined;
  readonly environmentLabel?: string | undefined;
  readonly repoScopeKey?: string | undefined;
}

export type InstructionsProposalWriteOutcome =
  | { readonly status: "written"; readonly bytes: number; readonly oversized: boolean }
  | { readonly status: "conflict" };

const isInstructionsError = Schema.is(InstructionsError);

/** Storage adapter for a proposal: local instructions by default, or a linked environment's. */
export interface InstructionsProposalTarget<E = InstructionsError, R = never> {
  readonly read: Effect.Effect<InstructionsProposalSnapshot, E, R>;
  readonly write: (input: {
    readonly text: string;
    readonly expectedUpdatedAt: string | null;
    readonly expectedRepoScopeKey?: string | undefined;
  }) => Effect.Effect<InstructionsProposalWriteOutcome, E, R>;
  /** Rechecked after the card is approved, before writing. */
  readonly beforeWrite?: Effect.Effect<void, E, R> | undefined;
  /** Expected refusals/not-found failures that should not log as internal server errors. */
  readonly isExpectedError?: (error: unknown) => boolean;
  /** Whether a post-approval error means the write did not apply and the card should withdraw. */
  readonly shouldWithdraw?: (error: unknown) => boolean;
}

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
      readonly syncedScope?: "shared" | "repo" | undefined;
      readonly text: string;
      readonly reason?: string | undefined;
    }) => Effect.Effect<InstructionsProposalResult, InstructionsError>;
    /** Same card, diff, rebase and withdrawal flow backed by a caller-provided target (e.g. a peer). */
    readonly proposeWith: <E, R = never>(input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly scope: AgentInstructionsScope;
      readonly syncedScope?: "shared" | "repo" | undefined;
      readonly text: string;
      readonly reason?: string | undefined;
      readonly target: InstructionsProposalTarget<E, R>;
    }) => Effect.Effect<InstructionsProposalResult, E | InstructionsError, R>;
  }
>()("onicode/instructions/InstructionsProposals") {}

const make = Effect.gen(function* () {
  const instructions = yield* InstructionsService;
  const cards = yield* HubApprovalRegistry;
  const projects = yield* ProjectStore.ProjectStoreV2;
  // Built above `layerRuntimeCoreDependencies` (before `layerProfileSyncRuntime`), so resolve
  // `ProfileSyncService` lazily at call time from the caller's context, matching MemoryServiceLive.
  const profileSyncService = Effect.serviceOption(ProfileSyncService.ProfileSyncService);

  const readScope = Effect.fnUntraced(function* (scope: AgentInstructionsScope) {
    const read = yield* instructions.read(
      scope.type === "project" ? { projectId: scope.projectId } : {},
    );
    return scope.type === "environment" ? read.environment : read.project;
  });

  const proposeOnce = Effect.fnUntraced(function* <E, R>(input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scope: AgentInstructionsScope;
    readonly syncedScope?: "shared" | "repo" | undefined;
    readonly text: string;
    readonly reason?: string | undefined;
    readonly target: InstructionsProposalTarget<E, R>;
  }): Effect.fn.Return<InstructionsProposalResult, E | InstructionsError, R> {
    const current = yield* input.target.read;
    const warnBytes = current.warnBytes ?? INSTRUCTIONS_WARN_BYTES;
    const proposed = input.text.trim() === "" ? "" : input.text.replace(/\s+$/u, "");
    if (proposed === current.text) {
      return {
        status: "unchanged" as const,
        bytes: current.bytes,
        oversized: current.bytes > warnBytes,
      };
    }
    const projectTitle = current.projectTitle;
    const rawEnvironmentLabel = current.environmentLabel?.trim();
    const environmentLabel =
      rawEnvironmentLabel !== undefined && rawEnvironmentLabel.length > 0
        ? rawEnvironmentLabel
        : undefined;
    const patch = instructionsPatch(current.text, proposed);
    const card: InstructionsProposalCard = {
      scope: input.scope.type,
      ...(input.syncedScope === undefined ? {} : { syncedScope: input.syncedScope }),
      ...(projectTitle === undefined ? {} : { projectTitle }),
      ...(environmentLabel === undefined ? {} : { environmentLabel }),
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
    const confirmation = {
      threadId: input.threadId,
      runId: input.runId,
      key: `instructions:${NodeCrypto.randomUUID()}`,
      appName: "Onicode",
      prompt: proposalPrompt({
        scope: input.scope,
        syncedScope: input.syncedScope,
        projectTitle,
        environmentLabel,
        reason: input.reason,
        patch,
      }),
      instructionsProposal: card,
    };
    const decision: ProviderApprovalDecision = yield* cards
      .confirm({ ...confirmation, timeout: PROPOSAL_TIMEOUT })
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
      oversized: current.bytes > warnBytes,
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
    const save = (text: string, expectedUpdatedAt: string | null) =>
      input.target
        .write({
          text,
          expectedUpdatedAt,
          ...(current.repoScopeKey === undefined
            ? {}
            : { expectedRepoScopeKey: current.repoScopeKey }),
        })
        .pipe(
          Effect.map((outcome) =>
            outcome.status === "written"
              ? {
                  status: "approved" as const,
                  bytes: outcome.bytes,
                  oversized: outcome.oversized,
                }
              : undefined,
          ),
        );
    // The card waited up to an hour: recheck caller authority, and rebase over edits made since.
    const saved = yield* Effect.gen(function* () {
      if (input.target.beforeWrite !== undefined) yield* input.target.beforeWrite;
      const first = yield* save(proposed, current.updatedAt);
      if (first !== undefined) return first;
      const entry = yield* input.target.read;
      // Never rebase or apply an approved repo proposal onto a different repository after rebind.
      if (current.repoScopeKey !== undefined && entry.repoScopeKey !== current.repoScopeKey) {
        return undefined;
      }
      if (entry.text === proposed) {
        return {
          status: "approved" as const,
          bytes: entry.bytes,
          oversized: entry.bytes > (entry.warnBytes ?? warnBytes),
        };
      }
      const text = rebasedText({ before: current.text, proposed, latest: entry.text });
      return text === undefined ? undefined : yield* save(text, entry.updatedAt);
    }).pipe(
      // If saving fails or is interrupted after approval, withdraw unless the peer may have applied it.
      Effect.onError((cause) => {
        const error = Option.getOrUndefined(Cause.findErrorOption(cause));
        return error !== undefined && input.target.shouldWithdraw?.(error) === false
          ? Effect.void
          : cards.withdrawApproval(confirmation);
      }),
    );
    if (saved !== undefined) {
      yield* counted("approved");
      return saved;
    }
    // What the user approved no longer fits the text, so the card must not read as saved.
    yield* cards.withdrawApproval(confirmation);
    yield* counted("conflict");
    return unchanged("conflict");
  });

  const proposeWith: InstructionsProposals["Service"]["proposeWith"] = Effect.fn(
    "InstructionsProposals.proposeWith",
  )(function* <E, R>(input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scope: AgentInstructionsScope;
    readonly syncedScope?: "shared" | "repo" | undefined;
    readonly text: string;
    readonly reason?: string | undefined;
    readonly target: InstructionsProposalTarget<E, R>;
  }) {
    return yield* proposeOnce(input).pipe(
      Effect.tapError((error) => {
        const expected = isInstructionsError(error)
          ? error.reason === "project_not_found" || error.reason === "not_bound"
          : (input.target.isExpectedError?.(error) ?? false);
        return Effect.all([
          FeatureMetrics.count(FeatureMetrics.instructionsProposals, { outcome: "failed" }),
          expected
            ? Effect.void
            : Effect.logError(
                `${typeof error === "object" && error !== null && "_tag" in error ? String(error._tag) : "Error"}: an instructions proposal failed`,
                { error },
              ),
        ]);
      }),
    );
  });

  const requireActiveProfileSync = Effect.gen(function* () {
    const profileSyncOpt = yield* profileSyncService;
    if (Option.isNone(profileSyncOpt)) {
      return yield* new InstructionsError({
        reason: "not_bound",
        message: "Synced instructions require an active Sync Profile.",
      });
    }
    const active = yield* profileSyncOpt.value.isActive.pipe(Effect.orElseSucceed(() => false));
    if (!active) {
      return yield* new InstructionsError({
        reason: "not_bound",
        message: "Synced instructions require an active Sync Profile.",
      });
    }
    return profileSyncOpt.value;
  });

  const localTarget = (
    scope: AgentInstructionsScope,
    syncedScope?: "shared" | "repo",
  ): InstructionsProposalTarget => {
    if (syncedScope === "shared") {
      return {
        read: requireActiveProfileSync.pipe(
          Effect.andThen(instructions.readShared({ type: "shared" })),
          Effect.map((current) => ({
            text: current.text,
            updatedAt: current.updatedAt,
            bytes: current.bytes,
            warnBytes: INSTRUCTIONS_WARN_BYTES,
          })),
        ),
        write: Effect.fn("InstructionsProposals.writeShared")(
          function* ({
            text,
            expectedUpdatedAt,
          }: {
            readonly text: string;
            readonly expectedUpdatedAt: string | null;
          }) {
            const profileSync = yield* requireActiveProfileSync;
            const written = yield* instructions.writeShared({
              scope: { type: "shared" },
              text,
              expectedUpdatedAt,
            });
            yield* profileSync
              .publishLocalSharedInstruction({
                scope: "shared",
                text: written.entry.text,
                fromLocalStore: true,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Failed to publish approved shared instruction proposal to profile sync",
                    { error },
                  ),
                ),
              );
            return {
              status: "written",
              bytes: written.entry.bytes,
              oversized: written.oversized,
            } satisfies InstructionsProposalWriteOutcome;
          },
          Effect.catchIf(
            (error) => error.reason === "conflict",
            (): Effect.Effect<InstructionsProposalWriteOutcome> =>
              Effect.succeed({ status: "conflict" }),
          ),
        ),
      };
    }

    if (syncedScope === "repo") {
      return {
        read: Effect.gen(function* () {
          yield* requireActiveProfileSync;
          if (scope.type !== "project") {
            return yield* new InstructionsError({
              reason: "not_bound",
              message: "Repository instructions require a project scope.",
            });
          }
          const read = yield* instructions.read({ projectId: scope.projectId });
          if (read.repoScopeKey === undefined) {
            return yield* new InstructionsError({
              reason: "not_bound",
              message: "This project is not linked to a synced repository.",
            });
          }
          const current = yield* instructions.readShared(
            { type: "repo", projectId: scope.projectId },
            read.repoScopeKey,
          );
          const projectTitle = Option.getOrUndefined(
            yield* projects.get(scope.projectId).pipe(Effect.orElseSucceed(Option.none)),
          )?.title;
          return {
            text: current.text,
            updatedAt: current.updatedAt,
            bytes: current.bytes,
            warnBytes: INSTRUCTIONS_WARN_BYTES,
            projectTitle,
            repoScopeKey: read.repoScopeKey,
          };
        }),
        write: Effect.fn("InstructionsProposals.writeRepo")(
          function* ({
            text,
            expectedUpdatedAt,
            expectedRepoScopeKey,
          }: {
            readonly text: string;
            readonly expectedUpdatedAt: string | null;
            readonly expectedRepoScopeKey?: string | undefined;
          }) {
            const profileSync = yield* requireActiveProfileSync;
            if (scope.type !== "project") {
              return yield* new InstructionsError({
                reason: "not_bound",
                message: "Repository instructions require a project scope.",
              });
            }
            const read = yield* instructions.read({ projectId: scope.projectId });
            if (read.repoScopeKey === undefined) {
              return yield* new InstructionsError({
                reason: "not_bound",
                message: "This project is not linked to a synced repository.",
              });
            }
            if (expectedRepoScopeKey !== undefined && read.repoScopeKey !== expectedRepoScopeKey) {
              return { status: "conflict" } satisfies InstructionsProposalWriteOutcome;
            }
            const repoScopeKey = read.repoScopeKey;
            const written = yield* instructions.writeShared({
              scope: { type: "repo", projectId: scope.projectId },
              repoScopeKey,
              text,
              expectedUpdatedAt,
            });
            yield* profileSync
              .publishLocalSharedInstruction({
                scope: "repo",
                repoScopeKey,
                text: written.entry.text,
                fromLocalStore: true,
              })
              .pipe(
                Effect.catch((error) =>
                  Effect.logWarning(
                    "Failed to publish approved repo instruction proposal to profile sync",
                    { error },
                  ),
                ),
              );
            return {
              status: "written",
              bytes: written.entry.bytes,
              oversized: written.oversized,
            } satisfies InstructionsProposalWriteOutcome;
          },
          Effect.catchIf(
            (error) => error.reason === "conflict",
            (): Effect.Effect<InstructionsProposalWriteOutcome> =>
              Effect.succeed({ status: "conflict" }),
          ),
        ),
      };
    }

    return {
      read: Effect.gen(function* () {
        const current = yield* readScope(scope);
        if (current === undefined) {
          return yield* new InstructionsError({
            reason: "project_not_found",
            message: "The project was not found.",
          });
        }
        const projectTitle =
          scope.type === "project"
            ? Option.getOrUndefined(
                yield* projects.get(scope.projectId).pipe(Effect.orElseSucceed(Option.none)),
              )?.title
            : undefined;
        return {
          text: current.text,
          updatedAt: current.updatedAt,
          bytes: current.bytes,
          warnBytes: INSTRUCTIONS_WARN_BYTES,
          projectTitle,
        };
      }),
      write: ({ text, expectedUpdatedAt }) =>
        instructions.write({ scope, text, expectedUpdatedAt }).pipe(
          Effect.tap((written) =>
            scope.type === "environment"
              ? profileSyncService.pipe(
                  Effect.flatMap((profileSyncOpt) =>
                    Option.isSome(profileSyncOpt)
                      ? profileSyncOpt.value
                          .publishLocalMachineInstruction({ text: written.entry.text })
                          .pipe(Effect.ignore)
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
          Effect.map((written): InstructionsProposalWriteOutcome => ({
            status: "written",
            bytes: written.entry.bytes,
            oversized: written.oversized,
          })),
          Effect.catchIf(
            (error) => error.reason === "conflict",
            (): Effect.Effect<InstructionsProposalWriteOutcome> =>
              Effect.succeed({ status: "conflict" }),
          ),
        ),
    };
  };

  const propose = Effect.fn("InstructionsProposals.propose")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly scope: AgentInstructionsScope;
    readonly syncedScope?: "shared" | "repo" | undefined;
    readonly text: string;
    readonly reason?: string | undefined;
  }) {
    let effectiveSyncedScope = input.syncedScope;
    if (input.scope.type === "environment" && effectiveSyncedScope === undefined) {
      const profileSyncOpt = yield* profileSyncService;
      if (Option.isSome(profileSyncOpt)) {
        const status = yield* profileSyncOpt.value.status().pipe(Effect.orElseSucceed(() => null));
        if (
          status !== null &&
          status.enabled &&
          status.profileId !== null &&
          status.memberCount >= 2
        ) {
          effectiveSyncedScope = "shared";
        }
      }
    }
    return yield* proposeWith({
      ...input,
      syncedScope: effectiveSyncedScope,
      target: localTarget(input.scope, effectiveSyncedScope),
    });
  });

  return InstructionsProposals.of({ propose, proposeWith });
});

export const layer = Layer.effect(InstructionsProposals, make);
