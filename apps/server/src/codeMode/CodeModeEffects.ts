import type {
  ExecId,
  RunCodeDelegatedEffect,
  RunCodeEffects,
  RunCodePrOutcomeEffect,
  RunCodeThreadReadEffect,
} from "@onicode/contracts";
import { readHtmlRenderReference, type HtmlRenderReference } from "@onicode/shared/htmlRender";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";

const MAX_DELEGATED_EFFECTS = 32;
const MAX_ID_LENGTH = 256;
const MAX_TITLE_LENGTH = 1_024;
const MAX_LINK_LENGTH = 2_048;

const boundedString = (value: unknown, maxLength: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= maxLength ? trimmed : undefined;
};

interface ExecEffectsState {
  readonly delegated: Array<RunCodeDelegatedEffect>;
  readonly seenTaskIds: Set<string>;
  readonly htmlRenders: Array<HtmlRenderReference>;
  readonly seenHtmlAttachmentIds: Set<string>;
  threadRead: RunCodeThreadReadEffect | undefined;
  prOutcome: RunCodePrOutcomeEffect | undefined;
  hasNonDelegationOp: boolean;
}

const makeEmptyState = (): ExecEffectsState => ({
  delegated: [],
  seenTaskIds: new Set(),
  htmlRenders: [],
  seenHtmlAttachmentIds: new Set(),
  threadRead: undefined,
  prOutcome: undefined,
  hasNonDelegationOp: false,
});

/**
 * Records structured side-effects for each `run_code` execution as built-in ops succeed,
 * independent of what value the script returns or whether an op result spilled to disk.
 */
export class CodeModeEffects extends Context.Service<
  CodeModeEffects,
  {
    /** Records one succeeded gate call's structured effects (before spill/IPC trimming). */
    readonly recordOp: (
      execId: ExecId,
      opName: string,
      args: unknown,
      result: unknown,
    ) => Effect.Effect<void>;
    /** Marks that a non-delegation gate op ran (e.g. `image()` or a failed/upstream op). */
    readonly recordOtherOp: (execId: ExecId) => Effect.Effect<void>;
    /** Takes the exec's effects once and clears the entry. */
    readonly finish: (
      execId: ExecId,
      options?: { readonly hasOtherOutput?: boolean },
    ) => Effect.Effect<RunCodeEffects | undefined>;
    /** Drops recorded effects for an aborted or discarded exec. */
    readonly discard: (execId: ExecId) => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeEffects") {}

const make = Effect.sync(() => {
  const byExec = new Map<ExecId, ExecEffectsState>();

  const stateOf = (execId: ExecId): ExecEffectsState => {
    let state = byExec.get(execId);
    if (state === undefined) {
      state = makeEmptyState();
      byExec.set(execId, state);
    }
    return state;
  };

  return CodeModeEffects.of({
    recordOp: Effect.fn("CodeModeEffects.recordOp")(function* (execId, opName, args, result) {
      yield* Effect.sync(() => {
        const state = stateOf(execId);
        if (opName !== "oni.tasks.delegate") {
          state.hasNonDelegationOp = true;
        }
        if (!Predicate.isObject(result)) return;

        switch (opName) {
          case "oni.tasks.delegate": {
            const taskId = boundedString(result.taskId, MAX_ID_LENGTH);
            if (
              taskId !== undefined &&
              !state.seenTaskIds.has(taskId) &&
              state.delegated.length < MAX_DELEGATED_EFFECTS
            ) {
              state.seenTaskIds.add(taskId);
              const childThreadId = boundedString(result.childThreadId, MAX_ID_LENGTH);
              const mode =
                Predicate.isObject(args) && typeof args.mode === "string"
                  ? boundedString(args.mode, 32)
                  : undefined;
              state.delegated.push({
                taskId,
                ...(childThreadId === undefined ? {} : { childThreadId }),
                ...(mode === undefined ? {} : { mode }),
              });
            }
            break;
          }
          case "oni.html.render": {
            const htmlRender = readHtmlRenderReference(result.htmlRender);
            if (
              htmlRender !== undefined &&
              !state.seenHtmlAttachmentIds.has(htmlRender.attachmentId)
            ) {
              state.seenHtmlAttachmentIds.add(htmlRender.attachmentId);
              state.htmlRenders.push(htmlRender);
            }
            break;
          }
          case "oni.threads.read":
          case "oni.threads.readAndAcknowledge": {
            const thread = Predicate.isObject(result.thread) ? result.thread : undefined;
            const threadId = boundedString(thread?.threadId, MAX_ID_LENGTH);
            if (threadId !== undefined) {
              const title = boundedString(thread?.title, MAX_TITLE_LENGTH);
              const link = boundedString(thread?.link, MAX_LINK_LENGTH);
              state.threadRead = {
                threadId,
                ...(title === undefined ? {} : { title }),
                ...(link === undefined ? {} : { link }),
              };
            }
            break;
          }
          case "oni.pullRequests.create":
          case "oni.pullRequests.update":
          case "oni.pullRequests.merge": {
            const created = typeof result.created === "boolean" ? result.created : undefined;
            const argState = Predicate.isObject(args) ? boundedString(args.state, 32) : undefined;
            const stateValue =
              boundedString(result.state, 32) ??
              (opName === "oni.pullRequests.update" ? argState : undefined);
            // Always replace any prior PR outcome so a later merge with unknown state never
            // leaves an earlier update's `closed` state on the execution envelope.
            state.prOutcome = {
              op: opName,
              ...(created === undefined ? {} : { created }),
              ...(stateValue === undefined ? {} : { state: stateValue }),
            };
            break;
          }
        }
      });
    }),
    recordOtherOp: Effect.fn("CodeModeEffects.recordOtherOp")(function* (execId) {
      yield* Effect.sync(() => {
        stateOf(execId).hasNonDelegationOp = true;
      });
    }),
    finish: Effect.fn("CodeModeEffects.finish")(function* (execId, options) {
      return yield* Effect.sync(() => {
        const state = byExec.get(execId);
        byExec.delete(execId);
        if (state === undefined) return undefined;
        const onlyDelegation =
          state.delegated.length > 0 &&
          !state.hasNonDelegationOp &&
          options?.hasOtherOutput !== true;
        const effects: RunCodeEffects = {
          ...(state.delegated.length > 0 ? { delegated: state.delegated } : {}),
          ...(onlyDelegation ? { onlyDelegation: true as const } : {}),
          ...(state.htmlRenders.length > 0 ? { htmlRenders: state.htmlRenders } : {}),
          ...(state.threadRead === undefined ? {} : { threadRead: state.threadRead }),
          ...(state.prOutcome === undefined ? {} : { prOutcome: state.prOutcome }),
        };
        return Object.keys(effects).length === 0 ? undefined : effects;
      });
    }),
    discard: Effect.fn("CodeModeEffects.discard")(function* (execId) {
      yield* Effect.sync(() => {
        byExec.delete(execId);
      });
    }),
  });
});

export const layer = Layer.effect(CodeModeEffects, make);
