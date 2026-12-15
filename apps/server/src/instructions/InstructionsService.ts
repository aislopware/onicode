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
  type SyncedInstructionsEntry,
  type SyncedInstructionsScope,
  type SyncedInstructionsWriteInput,
  type SyncedInstructionsWriteResult,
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
  repoInstructionsScopeKey,
} from "../persistence/AgentInstructions.ts";
import * as RepoBindings from "../persistence/RepoBindings.ts";
import {
  ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
  deliveryInContext,
  type InstructionsDeliveryPlan,
  measureInstructionsBytes,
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

export interface SyncedInstructionsWriteExtendedResult extends SyncedInstructionsWriteResult {
  readonly combinedBytes: number;
  readonly antigravityOversized: boolean;
  readonly repoScopeKey?: string;
}

export interface ApplySyncedInstructionInput {
  readonly scope: "shared" | "repo";
  readonly text: string;
  readonly repoScopeKey?: string;
  readonly updatedAt?: string;
}

export interface ApplySyncedInstructionResult {
  readonly changed: boolean;
  readonly previousText: string;
  readonly updatedAt: string | null;
}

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
    /** Read synced `shared` or `repo:<repoScopeKey>` instructions without widening legacy scopes. */
    readonly readShared: (
      scope: SyncedInstructionsScope,
      repoScopeKey?: string,
    ) => Effect.Effect<SyncedInstructionsEntry, InstructionsError>;
    /** Write synced `shared` or `repo:<repoScopeKey>` instructions and notify legacy subscribers. */
    readonly writeShared: (
      input: SyncedInstructionsWriteInput & { readonly repoScopeKey?: string },
    ) => Effect.Effect<SyncedInstructionsWriteExtendedResult, InstructionsError>;
    /** Materialize a synced profile instruction entry (`instructions/shared` or `instructions/repo/<key>`). */
    readonly applySyncedInstruction: (
      input: ApplySyncedInstructionInput,
    ) => Effect.Effect<ApplySyncedInstructionResult, InstructionsError>;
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
    /**
     * Adds a paragraph to a synced `shared` or `repo` instruction scope, skipping duplicates.
     */
    readonly appendShared: (input: {
      readonly scope: SyncedInstructionsScope;
      readonly repoScopeKey?: string;
      readonly text: string;
    }) => Effect.Effect<SyncedInstructionsWriteExtendedResult, InstructionsError>;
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
  const initialRepoBindings = yield* Effect.serviceOption(RepoBindings.RepoBindingRepository);
  // A change only tells readers to read again, so a slow reader can lose all but the latest.
  const changes = yield* PubSub.sliding<InstructionsChange>(64);

  const currentRepoBindings = Effect.gen(function* () {
    if (Option.isSome(initialRepoBindings)) return initialRepoBindings;
    return yield* Effect.serviceOption(RepoBindings.RepoBindingRepository);
  });

  const boundRepoScopeKeyForProject = Effect.fn("InstructionsService.boundRepoScopeKeyForProject")(
    function* (projectId: ProjectId) {
      const bindings = yield* currentRepoBindings;
      if (Option.isNone(bindings)) return undefined;
      const binding = yield* bindings.value
        .get(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none<RepoBindings.StoredRepoBinding>()));
      if (
        Option.isSome(binding) &&
        binding.value.boundVia !== "unlinked" &&
        binding.value.repoScopeKey !== null
      ) {
        return binding.value.repoScopeKey;
      }
      return undefined;
    },
  );

  const normalizeInstructionText = (raw: string): string =>
    raw.trim() === "" ? "" : raw.replace(/\s+$/u, "");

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

  const readByStorageKey = Effect.fn("InstructionsService.readByStorageKey")(function* (
    key: AgentInstructionsScopeKey,
  ) {
    const stored = yield* repository.get(key).pipe(Effect.mapError(storeFailed));
    const text = Option.isSome(stored) ? stored.value.text : "";
    return {
      text,
      updatedAt: Option.isSome(stored) ? stored.value.updatedAt : null,
      bytes: instructionsByteLength(text),
      present: Option.isSome(stored),
    };
  });

  const resolveSyncedStorageKey = Effect.fn("InstructionsService.resolveSyncedStorageKey")(
    function* (scope: SyncedInstructionsScope, explicitRepoScopeKey?: string) {
      if (scope.type === "shared") {
        return { storageKey: "shared" as AgentInstructionsScopeKey, repoScopeKey: undefined };
      }
      yield* requireProject(scope.projectId);
      const key =
        explicitRepoScopeKey?.trim() || (yield* boundRepoScopeKeyForProject(scope.projectId));
      if (key === undefined || key.length === 0) {
        return yield* new InstructionsError({
          reason: "not_bound",
          message: `Project ${scope.projectId} is not bound to a repository.`,
        });
      }
      return { storageKey: repoInstructionsScopeKey(key), repoScopeKey: key };
    },
  );

  const emitLegacyChangesForRepo = Effect.fn("InstructionsService.emitLegacyChangesForRepo")(
    function* (repoScopeKey: string, fallbackProjectId?: ProjectId) {
      const notified = new Set<string>();
      const bindings = yield* currentRepoBindings;
      if (Option.isSome(bindings)) {
        const rows = yield* bindings.value
          .listByRepoScopeKey(repoScopeKey)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<RepoBindings.StoredRepoBinding>));
        for (const row of rows) {
          notified.add(row.projectId);
          yield* PubSub.publish(changes, { scope: { type: "project", projectId: row.projectId } });
        }
      }
      if (fallbackProjectId !== undefined && !notified.has(fallbackProjectId)) {
        yield* PubSub.publish(changes, {
          scope: { type: "project", projectId: fallbackProjectId },
        });
      }
    },
  );

  const read = Effect.fn("InstructionsService.read")(function* (input: InstructionsReadInput) {
    const environment = yield* entry({ type: "environment" });
    const sharedStored = yield* readByStorageKey("shared");
    const shared: SyncedInstructionsEntry | undefined = sharedStored.present
      ? {
          scope: { type: "shared" },
          text: sharedStored.text,
          updatedAt: sharedStored.updatedAt,
          bytes: sharedStored.bytes,
        }
      : undefined;
    if (input.projectId === undefined) {
      return {
        environment,
        ...(shared !== undefined ? { shared } : {}),
        warnBytes: INSTRUCTIONS_WARN_BYTES,
      };
    }
    yield* requireProject(input.projectId);
    const project = yield* entry({ type: "project", projectId: input.projectId });
    const repoScopeKey = yield* boundRepoScopeKeyForProject(input.projectId);
    let repo: SyncedInstructionsEntry | undefined;
    if (repoScopeKey !== undefined) {
      const repoStored = yield* readByStorageKey(repoInstructionsScopeKey(repoScopeKey));
      if (repoStored.present) {
        repo = {
          scope: { type: "repo", projectId: input.projectId },
          text: repoStored.text,
          updatedAt: repoStored.updatedAt,
          bytes: repoStored.bytes,
        };
      }
    }
    return {
      environment,
      project,
      ...(shared !== undefined ? { shared } : {}),
      ...(repo !== undefined ? { repo } : {}),
      ...(repoScopeKey !== undefined ? { repoScopeKey } : {}),
      warnBytes: INSTRUCTIONS_WARN_BYTES,
    };
  });

  const readShared = Effect.fn("InstructionsService.readShared")(function* (
    scope: SyncedInstructionsScope,
    explicitRepoScopeKey?: string,
  ) {
    const { storageKey } = yield* resolveSyncedStorageKey(scope, explicitRepoScopeKey);
    const stored = yield* readByStorageKey(storageKey);
    return {
      scope,
      text: stored.text,
      updatedAt: stored.updatedAt,
      bytes: stored.bytes,
    } satisfies SyncedInstructionsEntry;
  });

  const writeShared = Effect.fn("InstructionsService.writeShared")(function* (
    input: SyncedInstructionsWriteInput & { readonly repoScopeKey?: string },
  ) {
    const { storageKey, repoScopeKey } = yield* resolveSyncedStorageKey(
      input.scope,
      input.repoScopeKey,
    );
    const text = normalizeInstructionText(input.text);
    if (instructionsByteLength(text) > INSTRUCTIONS_MAX_BYTES) {
      return yield* new InstructionsError({
        reason: "too_large",
        message: `Instructions are limited to ${INSTRUCTIONS_MAX_BYTES} bytes; this change would make them longer. Shorten them in Settings → Instructions first.`,
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    const written = yield* repository
      .set({
        key: storageKey,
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
    // Emit legacy scope change so older mobile clients re-read without widening AgentInstructionsScope.
    if (input.scope.type === "shared") {
      yield* PubSub.publish(changes, { scope: { type: "environment" } });
    } else if (repoScopeKey !== undefined) {
      yield* emitLegacyChangesForRepo(repoScopeKey, input.scope.projectId);
    }
    const stored = yield* readByStorageKey(storageKey);
    const saved: SyncedInstructionsEntry = {
      scope: input.scope,
      text: stored.text,
      updatedAt: stored.updatedAt,
      bytes: stored.bytes,
    };
    const resolved = yield* resolve({
      projectId: input.scope.type === "repo" ? input.scope.projectId : null,
    });
    const combined =
      resolved === null ? measureInstructionsBytes("") : measureInstructionsBytes(resolved.body);
    return {
      entry: saved,
      oversized: combined.oversized || saved.bytes > INSTRUCTIONS_WARN_BYTES,
      combinedBytes: combined.combinedBytes,
      antigravityOversized:
        combined.antigravityOversized || saved.bytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
      ...(repoScopeKey !== undefined ? { repoScopeKey } : {}),
    } satisfies SyncedInstructionsWriteExtendedResult;
  });

  const applySyncedInstruction = Effect.fn("InstructionsService.applySyncedInstruction")(function* (
    input: ApplySyncedInstructionInput,
  ) {
    if (input.scope === "repo" && (!input.repoScopeKey || input.repoScopeKey.trim() === "")) {
      return yield* new InstructionsError({
        reason: "not_bound",
        message: "Repository scope key is required for repo instructions.",
      });
    }
    const trimmedRepoKey = input.repoScopeKey?.trim();
    const storageKey: AgentInstructionsScopeKey =
      input.scope === "shared" ? "shared" : repoInstructionsScopeKey(trimmedRepoKey!);
    const text = normalizeInstructionText(input.text);
    if (instructionsByteLength(text) > INSTRUCTIONS_MAX_BYTES) {
      return yield* new InstructionsError({
        reason: "too_large",
        message: `Instructions are limited to ${INSTRUCTIONS_MAX_BYTES} bytes.`,
      });
    }
    const existing = yield* readByStorageKey(storageKey);
    if (existing.text === text) {
      return {
        changed: false,
        previousText: existing.text,
        updatedAt: existing.updatedAt,
      } satisfies ApplySyncedInstructionResult;
    }
    const updatedAt = input.updatedAt ?? DateTime.formatIso(yield* DateTime.now);
    yield* repository.set({ key: storageKey, text, updatedAt }).pipe(Effect.mapError(storeFailed));
    if (input.scope === "shared") {
      yield* PubSub.publish(changes, { scope: { type: "environment" } });
    } else if (trimmedRepoKey !== undefined) {
      yield* emitLegacyChangesForRepo(trimmedRepoKey);
    }
    return {
      changed: true,
      previousText: existing.text,
      updatedAt: text === "" ? null : updatedAt,
    } satisfies ApplySyncedInstructionResult;
  });

  const write = Effect.fn("InstructionsService.write")(function* (input: InstructionsWriteInput) {
    if (input.scope.type === "project") yield* requireProject(input.scope.projectId);
    // Trailing blank lines carry nothing; an all-blank save removes the scope.
    const text = normalizeInstructionText(input.text);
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

  const appendShared = Effect.fn("InstructionsService.appendShared")(function* (input: {
    readonly scope: SyncedInstructionsScope;
    readonly repoScopeKey?: string;
    readonly text: string;
  }) {
    const paragraph = input.text.trim();
    const current = yield* readShared(input.scope, input.repoScopeKey);
    const present = current.text.split(/\n\s*\n/u).some((part) => part.trim() === paragraph);
    if (paragraph === "" || present) {
      const resolved = yield* resolve({
        projectId: input.scope.type === "repo" ? input.scope.projectId : null,
      });
      const combined =
        resolved === null ? measureInstructionsBytes("") : measureInstructionsBytes(resolved.body);
      return {
        entry: current,
        oversized: combined.oversized || current.bytes > INSTRUCTIONS_WARN_BYTES,
        combinedBytes: combined.combinedBytes,
        antigravityOversized:
          combined.antigravityOversized || current.bytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
      } satisfies SyncedInstructionsWriteExtendedResult;
    }
    return yield* writeShared({
      scope: input.scope,
      ...(input.repoScopeKey !== undefined ? { repoScopeKey: input.repoScopeKey } : {}),
      text: current.text === "" ? paragraph : `${current.text}\n\n${paragraph}`,
      expectedUpdatedAt: current.updatedAt,
    });
  });

  const resolve = Effect.fn("InstructionsService.resolve")(function* (input: {
    readonly projectId: ProjectId | null;
  }) {
    const shared = yield* readByStorageKey("shared");
    const environment = yield* entry({ type: "environment" });
    let repo: { readonly label: string; readonly text: string } | undefined;
    let project: { readonly title: string; readonly text: string } | undefined;
    if (input.projectId !== null) {
      const repoScopeKey = yield* boundRepoScopeKeyForProject(input.projectId);
      if (repoScopeKey !== undefined) {
        const repoStored = yield* readByStorageKey(repoInstructionsScopeKey(repoScopeKey));
        if (repoStored.text !== "") {
          repo = { label: repoScopeKey, text: repoStored.text };
        }
      }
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
    return resolveInstructions({
      shared: shared.text,
      environment: environment.text,
      repo,
      project,
      rules,
    });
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
    readShared,
    writeShared,
    applySyncedInstruction,
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    append,
    appendShared,
    resolve,
    planDelivery,
    heldDelivery,
    recordDelivery,
    prepareTurn,
    deleteProject,
  });
});

export const layer = Layer.effect(InstructionsService, make);
