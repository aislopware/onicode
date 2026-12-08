import {
  type AgentInstructionsEntry,
  type AgentInstructionsScope,
  INSTRUCTIONS_MAX_BYTES,
  INSTRUCTIONS_WARN_BYTES,
  type InstructionsChange,
  InstructionsError,
  instructionsByteLength,
  type InstructionsReadInput,
  type InstructionsReadResult,
  type InstructionsWriteInput,
  type InstructionsWriteResult,
  type OrchestrationV2ProviderThread,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import {
  AgentInstructionsRepository,
  type AgentInstructionsScopeKey,
  projectScopeKey,
} from "../persistence/AgentInstructions.ts";
import {
  deliveryInContext,
  type InstructionsDeliveryPlan,
  planInstructionsDelivery,
  renderInstructionsBlock,
  type ResolvedInstructions,
  resolveInstructions,
  REVOKED_HASH,
} from "./instructionsBlock.ts";

export interface InstructionsTurnDelivery {
  /** What this turn's prompt carries. */
  readonly plan: InstructionsDeliveryPlan;
  /** The whole current block for native subagents; empty when the user has none. */
  readonly standing: string;
}

/**
 * Rules another feature adds to the instructions block, such as an enabled plugin's rules. They
 * rank below everything the user typed. Optional: without a source the block has no rules.
 * @public
 */
export class InstructionRuleSource extends Context.Service<
  InstructionRuleSource,
  {
    readonly rules: (input: {
      readonly projectId: ProjectId | null;
    }) => Effect.Effect<ReadonlyArray<{ readonly origin: string; readonly text: string }>>;
  }
>()("onicode/instructions/InstructionsService/InstructionRuleSource") {}

const scopeKey = (scope: AgentInstructionsScope): AgentInstructionsScopeKey =>
  scope.type === "environment" ? "environment" : projectScopeKey(scope.projectId);

const storeFailed = (cause: unknown) =>
  new InstructionsError({
    reason: "store_failed",
    message: "Onicode could not read or save the instructions.",
    cause,
  });

export class InstructionsService extends Context.Service<
  InstructionsService,
  {
    /** Environment instructions, and a project's when asked. */
    readonly read: (
      input: InstructionsReadInput,
    ) => Effect.Effect<InstructionsReadResult, InstructionsError>;
    /** A human's save. Empty text removes the scope's instructions. */
    readonly write: (
      input: InstructionsWriteInput,
    ) => Effect.Effect<InstructionsWriteResult, InstructionsError>;
    /**
     * Subscribes now, then streams each scope a save changed once it lands. Settings, approved
     * proposals and promoted notes all save through `write`.
     */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<InstructionsChange>, never, Scope.Scope>;
    /**
     * Adds a paragraph to a scope, for a confirmed note promoted into instructions. A paragraph
     * already present changes nothing.
     */
    readonly append: (input: {
      readonly scope: AgentInstructionsScope;
      readonly text: string;
    }) => Effect.Effect<InstructionsWriteResult, InstructionsError>;
    /** The block body agents get for a project's threads; null when nothing applies. */
    readonly resolve: (input: {
      readonly projectId: ProjectId | null;
    }) => Effect.Effect<ResolvedInstructions | null, InstructionsError>;
    /**
     * What the next prompted turn of this provider conversation must carry. `resolved` reuses
     * `prepareTurn`'s resolution; `prompted: false` is a turn with no prompt to carry a block,
     * which only gets the standing block for native subagents. `inherited`: `heldDelivery` of the
     * conversation a native fork copied, for the fork's first turn.
     */
    readonly planDelivery: (input: {
      readonly projectId: ProjectId | null;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly resolved?: ResolvedInstructions | null;
      readonly prompted?: boolean;
      readonly inherited?: string | undefined;
    }) => Effect.Effect<InstructionsTurnDelivery, InstructionsError>;
    /** The hash of the block this provider conversation still holds, and the run that sent it. */
    readonly heldDelivery: (
      providerThread: OrchestrationV2ProviderThread,
    ) => Effect.Effect<
      { readonly hash: string; readonly runId: RunId } | undefined,
      InstructionsError
    >;
    /**
     * Notes that the provider accepted a turn that carried `hash`. `sentAt` is taken before the
     * prompt goes out: a compaction the provider reports later outdates the record.
     */
    readonly recordDelivery: (input: {
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly hash: string;
      readonly sentAt: DateTime.Utc;
    }) => Effect.Effect<void, InstructionsError>;
    /**
     * Resolves a turn's instructions once. `mayDeliver`: any exist, or a conversation of the
     * thread was sent some it may now need revoked.
     */
    readonly prepareTurn: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId | null;
      /** `planDelivery`'s `inherited`: a native fork's history may hold a block to revoke. */
      readonly inherited?: string | undefined;
    }) => Effect.Effect<
      { readonly resolved: ResolvedInstructions | null; readonly mayDeliver: boolean },
      InstructionsError
    >;
    readonly deleteProject: (projectId: ProjectId) => Effect.Effect<void, InstructionsError>;
  }
>()("onicode/instructions/InstructionsService") {}

const make = Effect.gen(function* () {
  const repository = yield* AgentInstructionsRepository;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const ruleSource = yield* Effect.serviceOption(InstructionRuleSource);
  // A change only tells readers to read again, so a slow reader can lose all but the latest.
  const changes = yield* PubSub.sliding<InstructionsChange>(64);

  const requireProject = Effect.fn("InstructionsService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects.get(projectId).pipe(Effect.mapError(storeFailed));
    if (Option.isNone(project)) {
      return yield* new InstructionsError({
        reason: "project_not_found",
        message: `Project ${projectId} was not found.`,
      });
    }
    return project.value;
  });

  const entry = Effect.fn("InstructionsService.entry")(function* (scope: AgentInstructionsScope) {
    const stored = yield* repository.get(scopeKey(scope)).pipe(Effect.mapError(storeFailed));
    const text = Option.isSome(stored) ? stored.value.text : "";
    return {
      scope,
      text,
      updatedAt: Option.isSome(stored) ? stored.value.updatedAt : null,
      bytes: instructionsByteLength(text),
    } satisfies AgentInstructionsEntry;
  });

  const read = Effect.fn("InstructionsService.read")(function* (input: InstructionsReadInput) {
    const environment = yield* entry({ type: "environment" });
    if (input.projectId === undefined) return { environment, warnBytes: INSTRUCTIONS_WARN_BYTES };
    yield* requireProject(input.projectId);
    const project = yield* entry({ type: "project", projectId: input.projectId });
    return { environment, project, warnBytes: INSTRUCTIONS_WARN_BYTES };
  });

  const write = Effect.fn("InstructionsService.write")(function* (input: InstructionsWriteInput) {
    if (input.scope.type === "project") yield* requireProject(input.scope.projectId);
    // Trailing blank lines carry nothing; an all-blank save removes the scope.
    const text = input.text.trim() === "" ? "" : input.text.replace(/\s+$/u, "");
    // The wire caps a Settings save; appends and rebased proposals grow text past what it sent.
    if (instructionsByteLength(text) > INSTRUCTIONS_MAX_BYTES) {
      return yield* new InstructionsError({
        reason: "too_large",
        message: `Instructions are limited to ${INSTRUCTIONS_MAX_BYTES} bytes; this change would make them longer. Shorten them in Settings → Instructions first.`,
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const written = yield* repository
      .set({
        key: scopeKey(input.scope),
        text,
        updatedAt: now,
        ...(input.expectedUpdatedAt === undefined ? {} : { expected: input.expectedUpdatedAt }),
      })
      .pipe(Effect.mapError(storeFailed));
    if (!written) {
      return yield* new InstructionsError({
        reason: "conflict",
        message: "The instructions changed since they were opened. Reload them and try again.",
      });
    }
    yield* PubSub.publish(changes, { scope: input.scope });
    const saved = yield* entry(input.scope);
    return { entry: saved, oversized: saved.bytes > INSTRUCTIONS_WARN_BYTES };
  });

  const append = Effect.fn("InstructionsService.append")(function* (input: {
    readonly scope: AgentInstructionsScope;
    readonly text: string;
  }) {
    const paragraph = input.text.trim();
    const current = yield* entry(input.scope);
    const present = current.text.split(/\n\s*\n/u).some((part) => part.trim() === paragraph);
    if (paragraph === "" || present) {
      return { entry: current, oversized: current.bytes > INSTRUCTIONS_WARN_BYTES };
    }
    return yield* write({
      scope: input.scope,
      text: current.text === "" ? paragraph : `${current.text}\n\n${paragraph}`,
      expectedUpdatedAt: current.updatedAt,
    });
  });

  const resolve = Effect.fn("InstructionsService.resolve")(function* (input: {
    readonly projectId: ProjectId | null;
  }) {
    const environment = yield* entry({ type: "environment" });
    let project: { readonly title: string; readonly text: string } | undefined;
    if (input.projectId !== null) {
      const row = yield* projects.get(input.projectId).pipe(Effect.mapError(storeFailed));
      if (Option.isSome(row)) {
        const stored = yield* entry({ type: "project", projectId: input.projectId });
        project = { title: row.value.title, text: stored.text };
      }
    }
    // Layers memoize by reference, so this instance may be built where plugins are not yet in
    // context; the caller's context has them.
    const source = Option.isSome(ruleSource)
      ? ruleSource
      : yield* Effect.serviceOption(InstructionRuleSource);
    const rules = Option.isSome(source)
      ? yield* source.value.rules({ projectId: input.projectId })
      : [];
    return resolveInstructions({ environment: environment.text, project, rules });
  });

  const planDelivery = Effect.fn("InstructionsService.planDelivery")(
    function* (input: {
      readonly projectId: ProjectId | null;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly resolved?: ResolvedInstructions | null;
      readonly prompted?: boolean;
      readonly inherited?: string | undefined;
    }) {
      const provider = FeatureMetrics.providerKind(input.providerThread.driver);
      const current =
        input.resolved === undefined
          ? yield* resolve({ projectId: input.projectId })
          : input.resolved;
      const standing = current === null ? "" : renderInstructionsBlock(current.body, false);
      if (input.prompted === false) {
        return { plan: { type: "none" }, standing } satisfies InstructionsTurnDelivery;
      }
      const delivery = yield* repository
        .getDelivery(input.providerThread.id)
        .pipe(Effect.mapError(storeFailed));
      const plan = planInstructionsDelivery({
        current,
        delivery: Option.getOrUndefined(delivery),
        nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
        inherited: input.inherited,
      });
      const sentBytes = plan.type === "send" ? FeatureMetrics.utf8Bytes(plan.block) : 0;
      const standingBytes = FeatureMetrics.utf8Bytes(standing);
      yield* Effect.annotateCurrentSpan({
        "instructions.sent_bytes": sentBytes,
        "instructions.standing_bytes": standingBytes,
      });
      yield* FeatureMetrics.count(FeatureMetrics.instructionsDeliveries, {
        provider,
        outcome: plan.type === "send" ? "sent" : current === null ? "none" : "unchanged",
        oversize: standingBytes > INSTRUCTIONS_WARN_BYTES,
      });
      if (plan.type === "send") {
        yield* FeatureMetrics.sample(FeatureMetrics.contextBytes, sentBytes, {
          provider,
          part: "instructions",
        });
      }
      return { plan, standing } satisfies InstructionsTurnDelivery;
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : FeatureMetrics.count(FeatureMetrics.instructionsDeliveries, {
                provider: FeatureMetrics.providerKind(input.providerThread.driver),
                outcome: "failed",
              }),
        ),
      ),
  );

  const heldDelivery = Effect.fn("InstructionsService.heldDelivery")(function* (
    providerThread: OrchestrationV2ProviderThread,
  ) {
    const delivery = Option.getOrUndefined(
      yield* repository.getDelivery(providerThread.id).pipe(Effect.mapError(storeFailed)),
    );
    return deliveryInContext(delivery, providerThread.nativeThreadRef?.nativeId ?? null)
      ? { hash: delivery.hash, runId: delivery.runId }
      : undefined;
  });

  const recordDelivery = Effect.fn("InstructionsService.recordDelivery")(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly hash: string;
    readonly sentAt: DateTime.Utc;
  }) {
    yield* repository
      .putDelivery({
        providerThreadId: input.providerThread.id,
        threadId: input.threadId,
        nativeThreadId: input.providerThread.nativeThreadRef?.nativeId ?? null,
        runId: input.runId,
        hash: input.hash,
        deliveredAt: DateTime.formatIso(input.sentAt),
      })
      .pipe(Effect.mapError(storeFailed));
  });

  const prepareTurn = Effect.fn("InstructionsService.prepareTurn")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId | null;
    readonly inherited?: string | undefined;
  }) {
    const resolved = yield* resolve({ projectId: input.projectId });
    const mayDeliver =
      resolved !== null ||
      (input.inherited !== undefined && input.inherited !== REVOKED_HASH) ||
      (yield* repository.hasDeliveries(input.threadId).pipe(Effect.mapError(storeFailed)));
    return { resolved, mayDeliver };
  });

  const deleteProject = Effect.fn("InstructionsService.deleteProject")(function* (
    projectId: ProjectId,
  ) {
    yield* repository.deleteScope(projectScopeKey(projectId)).pipe(Effect.mapError(storeFailed));
  });

  return InstructionsService.of({
    read,
    write,
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    append,
    resolve,
    planDelivery,
    heldDelivery,
    recordDelivery,
    prepareTurn,
    deleteProject,
  });
});

export const layer = Layer.effect(InstructionsService, make);
