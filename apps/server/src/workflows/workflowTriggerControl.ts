import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";

/** Per-workflow local trigger & drain state (never synced across machines). */
export interface WorkflowLocalControlState {
  /** Defaults to `true` for locally authored workflows, `false` for newly approved synced workflows. */
  readonly triggersEnabled: boolean;
  /** When `true`, all 5 trigger kinds stop immediately and files delete once `unfinishedRuns === 0`. */
  readonly draining: boolean;
  readonly syncOwned?: boolean;
  readonly closureDir?: string;
}

export const DEFAULT_WORKFLOW_CONTROL_STATE: WorkflowLocalControlState = {
  triggersEnabled: true,
  draining: false,
};

/** Optional local trigger/drain controller gating all 5 workflow trigger kinds in `WorkflowEngine`. */
export class WorkflowTriggerControl extends Context.Service<
  WorkflowTriggerControl,
  {
    readonly isTriggersAllowed: (workflowName: string) => Effect.Effect<boolean>;
    readonly isDraining: (workflowName: string) => Effect.Effect<boolean>;
    readonly getState: (workflowName: string) => Effect.Effect<WorkflowLocalControlState>;
    readonly setState: (
      workflowName: string,
      state: WorkflowLocalControlState,
    ) => Effect.Effect<void>;
    readonly deleteState: (workflowName: string) => Effect.Effect<void>;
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
      isTriggersAllowed: Effect.fn("WorkflowTriggerControl.isTriggersAllowed")(function* (
        workflowName: string,
      ) {
        const s = yield* getState(workflowName);
        return s.triggersEnabled && !s.draining;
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
