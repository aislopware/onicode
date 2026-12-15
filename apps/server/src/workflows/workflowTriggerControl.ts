import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

/** Per-workflow local trigger & drain state (never synced across machines). */
export interface WorkflowLocalControlState {
  /** Defaults to `true` for locally authored workflows, `false` for newly approved synced workflows. */
  readonly triggersEnabled: boolean;
  /** When `true`, all 5 trigger kinds stop immediately and files delete once `unfinishedRuns === 0`. */
  readonly draining: boolean;
  /** True when synced workflow `runsOn` targets another member, gating triggers independently of `triggersEnabled`. */
  readonly runsOnBlocked?: boolean;
  readonly syncOwned?: boolean;
  readonly closureDir?: string;
  readonly fileName?: string;
}

export const DEFAULT_WORKFLOW_CONTROL_STATE: WorkflowLocalControlState = {
  triggersEnabled: true,
  draining: false,
};

const FAIL_CLOSED_WORKFLOW_CONTROL_STATE: WorkflowLocalControlState = {
  triggersEnabled: false,
  draining: false,
};

const PersistedWorkflowControlState = Schema.Struct({
  triggersEnabled: Schema.Boolean,
  draining: Schema.Boolean,
  runsOnBlocked: Schema.optionalKey(Schema.Boolean),
  syncOwned: Schema.optionalKey(Schema.Boolean),
  closureDir: Schema.optionalKey(Schema.String),
  fileName: Schema.optionalKey(Schema.String),
});

const PersistedWorkflowControlFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    quarantined: Schema.optionalKey(Schema.Boolean),
    workflows: Schema.Record(Schema.String, PersistedWorkflowControlState),
  }),
);
const decodePersistedControlFile = Schema.decodeUnknownOption(PersistedWorkflowControlFile);
const encodePersistedControlFile = Schema.encodeSync(PersistedWorkflowControlFile);

/** Optional local trigger/drain controller gating all 5 workflow trigger kinds in `WorkflowEngine`. */
export class WorkflowTriggerControl extends Context.Service<
  WorkflowTriggerControl,
  {
    readonly isTriggersAllowed: (workflowName: string) => Effect.Effect<boolean>;
    readonly isDraining: (workflowName: string) => Effect.Effect<boolean>;
    readonly getState: (workflowName: string) => Effect.Effect<WorkflowLocalControlState>;
    readonly listStates: () => Effect.Effect<ReadonlyMap<string, WorkflowLocalControlState>>;
    readonly setState: (
      workflowName: string,
      state: WorkflowLocalControlState,
    ) => Effect.Effect<void>;
    readonly deleteState: (workflowName: string) => Effect.Effect<void>;
    readonly isQuarantined?: () => Effect.Effect<boolean>;
    readonly clearQuarantine?: () => Effect.Effect<void>;
  }
>()("onicode/workflows/workflowTriggerControl") {}

export const makeInMemoryWorkflowTriggerControl = Effect.fn("WorkflowTriggerControl.makeInMemory")(
  function* (initial?: Readonly<Record<string, WorkflowLocalControlState>>) {
    const map = yield* Ref.make(
      new Map<string, WorkflowLocalControlState>(Object.entries(initial ?? {})),
    );
    const getState = Effect.fn("WorkflowTriggerControl.getState")(function* (workflowName: string) {
      return (yield* Ref.get(map)).get(workflowName) ?? DEFAULT_WORKFLOW_CONTROL_STATE;
    });
    return WorkflowTriggerControl.of({
      getState,
      listStates: Effect.fn("WorkflowTriggerControl.listStates")(() => Ref.get(map)),
      isQuarantined: Effect.fn("WorkflowTriggerControl.isQuarantined")(() => Effect.succeed(false)),
      clearQuarantine: Effect.fn("WorkflowTriggerControl.clearQuarantine")(() => Effect.void),
      isTriggersAllowed: Effect.fn("WorkflowTriggerControl.isTriggersAllowed")(function* (
        workflowName: string,
      ) {
        const s = yield* getState(workflowName);
        return s.triggersEnabled && !s.draining && s.runsOnBlocked !== true;
      }),
      isDraining: Effect.fn("WorkflowTriggerControl.isDraining")(function* (workflowName: string) {
        return (yield* getState(workflowName)).draining;
      }),
      setState: Effect.fn("WorkflowTriggerControl.setState")(function* (
        workflowName: string,
        state: WorkflowLocalControlState,
      ) {
        yield* Ref.update(map, (m) => new Map(m).set(workflowName, state));
      }),
      deleteState: Effect.fn("WorkflowTriggerControl.deleteState")(function* (
        workflowName: string,
      ) {
        yield* Ref.update(map, (m) => {
          const next = new Map(m);
          next.delete(workflowName);
          return next;
        });
      }),
    });
  },
);

export const makeFileWorkflowTriggerControl = Effect.fn("WorkflowTriggerControl.makeFile")(
  function* (filePath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const writeLock = yield* Semaphore.make(1);

    let initialQuarantined = false;
    let needsQuarantinePersist = false;
    const initialEntries = new Map<string, WorkflowLocalControlState>();
    const raw = yield* fs.readFileString(filePath).pipe(Effect.option);
    if (Option.isSome(raw)) {
      const decoded = decodePersistedControlFile(raw.value);
      if (Option.isSome(decoded)) {
        initialQuarantined = decoded.value.quarantined === true;
        for (const [name, entry] of Object.entries(decoded.value.workflows)) {
          initialEntries.set(name, entry);
        }
      } else {
        initialQuarantined = true;
        needsQuarantinePersist = true;
        const nowMs = yield* Clock.currentTimeMillis;
        const quarantinePath = `${filePath}.corrupt.${nowMs}`;
        yield* fs.rename(filePath, quarantinePath).pipe(
          Effect.tap(() =>
            Effect.logError(
              "Quarantined corrupt workflow trigger control file; failing closed for unrecognized workflows",
              { filePath, quarantinePath },
            ),
          ),
          Effect.catch((cause) =>
            Effect.logError(
              "Failed to quarantine corrupt workflow trigger control file; failing closed for unrecognized workflows",
              { filePath, quarantinePath, cause },
            ),
          ),
        );
      }
    }

    const quarantinedRef = yield* Ref.make(initialQuarantined);
    const map = yield* Ref.make<ReadonlyMap<string, WorkflowLocalControlState>>(initialEntries);

    const persistLocked = Effect.fn("WorkflowTriggerControl.persistLocked")(function* (
      next: ReadonlyMap<string, WorkflowLocalControlState>,
      quarantined: boolean,
    ) {
      const parent = path.dirname(filePath);
      const mkdirResult = yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.result);
      if (mkdirResult._tag === "Failure") {
        yield* Effect.logError("Failed to create workflow trigger control directory", {
          filePath,
          parent,
          cause: mkdirResult.failure,
        });
        return;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const staging = `${filePath}.tmp.${process.pid}.${nowMs}`;
      const serialized = encodePersistedControlFile({
        version: 1,
        ...(quarantined ? { quarantined: true } : {}),
        workflows: Object.fromEntries(next.entries()),
      });
      yield* fs.writeFileString(staging, `${serialized}\n`).pipe(
        Effect.andThen(fs.rename(staging, filePath)),
        Effect.tapError(() =>
          fs.remove(staging, { force: true }).pipe(
            Effect.catch((cleanupCause) =>
              Effect.logWarning("Failed to clean up workflow trigger staging file", {
                staging,
                cause: cleanupCause,
              }),
            ),
          ),
        ),
        Effect.catch((cause) =>
          Effect.logError("Failed to persist workflow trigger control state", {
            filePath,
            staging,
            cause,
          }),
        ),
      );
    });

    // Persist quarantine sentinel immediately so subsequent restarts continue failing closed.
    if (needsQuarantinePersist) {
      yield* persistLocked(initialEntries, true);
    }

    const getState = Effect.fn("WorkflowTriggerControl.getState")(function* (workflowName: string) {
      const existing = (yield* Ref.get(map)).get(workflowName);
      if (existing !== undefined) return existing;
      const isQuarantined = yield* Ref.get(quarantinedRef);
      return isQuarantined ? FAIL_CLOSED_WORKFLOW_CONTROL_STATE : DEFAULT_WORKFLOW_CONTROL_STATE;
    });

    return WorkflowTriggerControl.of({
      getState,
      listStates: Effect.fn("WorkflowTriggerControl.listStates")(() => Ref.get(map)),
      isQuarantined: Effect.fn("WorkflowTriggerControl.isQuarantined")(() =>
        Ref.get(quarantinedRef),
      ),
      clearQuarantine: Effect.fn("WorkflowTriggerControl.clearQuarantine")(() =>
        writeLock.withPermits(1)(
          Effect.gen(function* () {
            const wasQuarantined = yield* Ref.get(quarantinedRef);
            if (!wasQuarantined) return;
            yield* Ref.set(quarantinedRef, false);
            const current = yield* Ref.get(map);
            yield* persistLocked(current, false);
          }),
        ),
      ),
      isTriggersAllowed: Effect.fn("WorkflowTriggerControl.isTriggersAllowed")(function* (
        workflowName: string,
      ) {
        const s = yield* getState(workflowName);
        return s.triggersEnabled && !s.draining && s.runsOnBlocked !== true;
      }),
      isDraining: Effect.fn("WorkflowTriggerControl.isDraining")(function* (workflowName: string) {
        return (yield* getState(workflowName)).draining;
      }),
      setState: Effect.fn("WorkflowTriggerControl.setState")(function* (
        workflowName: string,
        state: WorkflowLocalControlState,
      ) {
        yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            const next = new Map(yield* Ref.get(map));
            next.set(workflowName, state);
            yield* Ref.set(map, next);
            yield* persistLocked(next, yield* Ref.get(quarantinedRef));
          }),
        );
      }),
      deleteState: Effect.fn("WorkflowTriggerControl.deleteState")(function* (
        workflowName: string,
      ) {
        yield* writeLock.withPermits(1)(
          Effect.gen(function* () {
            const next = new Map(yield* Ref.get(map));
            if (!next.delete(workflowName)) return;
            yield* Ref.set(map, next);
            yield* persistLocked(next, yield* Ref.get(quarantinedRef));
          }),
        );
      }),
    });
  },
);

export const layer = Layer.effect(
  WorkflowTriggerControl,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* makeFileWorkflowTriggerControl(
      path.join(config.stateDir, "workflow-triggers.json"),
    );
  }),
);
