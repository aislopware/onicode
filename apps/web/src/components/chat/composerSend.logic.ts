import type {
  EnvironmentId,
  ModelSelection,
  ProviderDriverKind,
  RuntimeMode,
  RuntimeRequestId,
  ServerProvider,
  ThreadContextRecord,
} from "@onicode/contracts";
import { msg, mSource } from "gt-react";
import { type MessageResolver } from "../../i18n/messages";
import { collectInlineContextIds } from "../../lib/composerContextReferences";
import { filterTerminalContextsWithText } from "../../lib/terminalContext";
import type { ComposerThreadDraftState } from "../../composerDraftStore";

/** Compare user content, including edited image bytes, without treating upload metadata as an edit. */
export function composerDraftContentChanged(
  before: ComposerThreadDraftState | null,
  after: ComposerThreadDraftState | null,
): boolean {
  if (before === after) return false;
  if (!before || !after) return true;
  const sameIds = (left: ReadonlyArray<{ id: string }>, right: ReadonlyArray<{ id: string }>) =>
    left.length === right.length && left.every((item, index) => item.id === right[index]?.id);
  return (
    before.prompt !== after.prompt ||
    !sameIds(before.images, after.images) ||
    before.images.some((image, index) => image.file !== after.images[index]?.file) ||
    !sameIds(before.files, after.files) ||
    before.terminalContexts !== after.terminalContexts ||
    before.previewAnnotations !== after.previewAnnotations ||
    before.reviewComments !== after.reviewComments ||
    before.threadContexts !== after.threadContexts ||
    before.environmentContexts !== after.environmentContexts ||
    before.replyTo !== after.replyTo
  );
}

/** Attached threads the prompt still links to; replacing linked text leaves stale records. */
export function referencedThreadContexts(draft: {
  readonly prompt: string;
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
}): ReadonlyArray<ThreadContextRecord> {
  if (draft.threadContexts.length === 0) return [];
  const referenced = new Set(collectInlineContextIds(draft.prompt));
  return draft.threadContexts.filter((record) => referenced.has(record.contextId));
}

interface ThreadReaders {
  readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  readonly candidateEnvironmentIds: ReadonlyArray<EnvironmentId>;
  /** The draft's machine and the machines it links to, which the send guard also checks. */
  readonly draftEnvironmentId: EnvironmentId | null;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
}

/**
 * The candidates whose agent can read every attached thread. A machine holding all of them
 * comes first; only without one does the draft's machine count through its links.
 */
export function environmentsReadingEveryThread(input: ThreadReaders): EnvironmentId[] {
  const owners = input.candidateEnvironmentIds.filter((environmentId) =>
    input.threadContexts.every((record) => record.environmentId === environmentId),
  );
  if (owners.length > 0) return owners;
  return input.candidateEnvironmentIds.filter(
    (environmentId) =>
      environmentId === input.draftEnvironmentId &&
      input.threadContexts.every(
        (record) =>
          record.environmentId === environmentId ||
          input.linkedEnvironments.has(record.environmentId),
      ),
  );
}

/** Why a send waits for the user to pick a machine when no machine was chosen automatically. */
export function loadBalancingSendWarning(
  input: ThreadReaders & { readonly pending: boolean },
  resolve: MessageResolver = mSource,
) {
  if (input.pending) {
    return {
      title: resolve(msg("Checking machine resources")),
      description: resolve(
        msg("Resource checks are still running. You can choose a machine in the composer."),
      ),
    };
  }
  const noMachineReadsEveryThread =
    input.threadContexts.length > 0 && environmentsReadingEveryThread(input).length === 0;
  return {
    title: resolve(msg("Choose a machine to continue")),
    description: noMachineReadsEveryThread
      ? resolve(
          msg(
            "No machine can read every attached thread. Choose a machine in the composer or remove the threads.",
          ),
        )
      : resolve(
          msg(
            "No eligible machine has available resources. Choose a machine in the composer to override.",
          ),
        ),
  };
}

/**
 * Why a multiple-model send cannot start: the server predates worktree bootstrap, or the
 * draft is not a new thread on a Git branch with at least one model.
 */
export function multipleModelSendBlock(input: {
  readonly selectionCount: number;
  readonly serverSupportsWorktreeBootstrap: boolean;
  readonly isLocalDraftThread: boolean;
  readonly isGitRepo: boolean;
  readonly branch: string | null;
}): "server-outdated" | "needs-new-git-thread" | null {
  if (!input.serverSupportsWorktreeBootstrap) return "server-outdated";
  if (
    !input.isLocalDraftThread ||
    !input.isGitRepo ||
    !input.branch ||
    input.selectionCount === 0
  ) {
    return "needs-new-git-thread";
  }
  return null;
}

/**
 * Only text goes out with this draft, so a command in it can run locally. A send waits for
 * compressing images and drops expired terminal contexts, so those count and these do not.
 */
export function composerHoldsNoAttachedContext(draft: {
  readonly images: ReadonlyArray<unknown>;
  readonly files: ReadonlyArray<unknown>;
  readonly preparingImageCount: number;
  readonly terminalContexts: ReadonlyArray<{ readonly text: string }>;
  readonly previewAnnotations: ReadonlyArray<unknown>;
  readonly reviewComments: ReadonlyArray<unknown>;
  readonly threadContexts: ReadonlyArray<unknown>;
  readonly environmentContexts: ReadonlyArray<unknown>;
}): boolean {
  return (
    draft.images.length + draft.files.length + draft.preparingImageCount === 0 &&
    filterTerminalContextsWithText(draft.terminalContexts).length === 0 &&
    draft.previewAnnotations.length === 0 &&
    draft.reviewComments.length === 0 &&
    draft.threadContexts.length === 0 &&
    draft.environmentContexts.length === 0
  );
}

/** A stored draft holds only text when neither a reply nor attached context goes out with it. */
export function composerDraftHoldsOnlyText(
  draft:
    | (Omit<Parameters<typeof composerHoldsNoAttachedContext>[0], "preparingImageCount"> & {
        readonly replyTo: unknown;
      })
    | null,
  preparingImageCount: number,
): boolean {
  if (draft === null) return preparingImageCount === 0;
  return (
    draft.replyTo === null && composerHoldsNoAttachedContext({ ...draft, preparingImageCount })
  );
}

/**
 * What a prompt that opens a panel does instead of sending, or null when it sends as a message.
 * Panels open on the thread on screen, so a command dictated elsewhere stays in its own draft.
 */
export function composerPanelCommand<View>(input: {
  readonly usageLimits: boolean;
  readonly sessionView: View | null;
  readonly detached: boolean;
}):
  | { readonly type: "keep-draft" }
  | { readonly type: "usage-limits" }
  | { readonly type: "session-view"; readonly view: View }
  | null {
  if (!input.usageLimits && input.sessionView === null) return null;
  if (input.detached) return { type: "keep-draft" };
  if (input.usageLimits) return { type: "usage-limits" };
  return input.sessionView === null ? null : { type: "session-view", view: input.sessionView };
}

/** Why a message sent over pending approvals did not go out, or null to stop quietly. */
export function approvalRedirectNotice(
  input: {
    readonly draftChanged: boolean;
    readonly declined: boolean;
    readonly approvalResponding: boolean;
    readonly approvalArrived: boolean;
  },
  resolve: MessageResolver = mSource,
): string | null {
  if (input.draftChanged) {
    return input.declined
      ? resolve(msg("Approval declined. Your message changed, so it wasn't sent."))
      : resolve(msg("Your message changed, so it wasn't sent."));
  }
  if (input.approvalResponding) {
    return resolve(msg("An approval is already being answered, so your message wasn't sent."));
  }
  if (input.declined && input.approvalArrived) {
    return resolve(msg("Another approval arrived, so your message wasn't sent."));
  }
  return null;
}

/**
 * The approvals when Send was pressed. A send declines or answers only the shown ones, and stops
 * if one is pending that was not then. `pending` also holds those the typing guard hid, which a
 * send leaves pending rather than treating as new.
 */
export interface ApprovalsAtPress {
  readonly shown: ReadonlyArray<RuntimeRequestId>;
  readonly pending: ReadonlyArray<RuntimeRequestId>;
}

/** The model picked in the composer. */
export interface ComposerModelSettings {
  readonly selectedProvider: ProviderDriverKind;
  readonly selectedModel: string;
  readonly selectedProviderModels: ReadonlyArray<ServerProvider["models"][number]>;
  readonly selectedPromptEffort: string | null;
  readonly selectedModelSelection: ModelSelection;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
}

/** The mode and model shown when Send was pressed. */
export interface ComposerSendSettings extends ComposerModelSettings {
  readonly runtimeMode: RuntimeMode;
}

/**
 * What a send acts on as of the press. A send held for compressing images or dictation goes
 * with these, not with a mode or model picked while it waited.
 */
export interface SendAtPress {
  readonly approvals: ApprovalsAtPress;
  /** A draft moved to another environment since goes with that composer's mode and model. */
  readonly environmentId: EnvironmentId;
  readonly settings: ComposerSendSettings;
}
