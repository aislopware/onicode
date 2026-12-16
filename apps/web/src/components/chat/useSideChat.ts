import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@onicode/client-runtime/errors";

import {
  CommandId,
  type ModelSelection,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@onicode/contracts";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import type { StartThreadTurnInput } from "@onicode/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
} from "@onicode/client-runtime/unconfirmed-side-chat-fork";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { stackedThreadToast, toastManager } from "../ui/toast";

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & { readonly titleSeed: string };

/** The thread a side chat forks and the parent composer's settings, read at Send. */
export interface SideChatSource {
  readonly threadRef: ScopedThreadRef;
  readonly runtimeMode: RuntimeMode;
  readonly modelSelection: ModelSelection | undefined;
}

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

/**
 * Starts side chats from `threadRef`, or offers none when it is null (`open` forks and sends
 * `message` with the source's settings; `openDraft` leaves `draft` unsent in the side chat's
 * composer and returns false at once when another side chat is still starting, so the caller can
 * keep what it would have sent).
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  /** Reports a failed start on the thread it started from, which may no longer be on screen. */
  readonly onError: (message: string, threadRef: ScopedThreadRef) => void;
}) {
  const m = useMessages();
  const pendingRef = useRef(false);
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const start = async (
    source: SideChatSource,
    content: SideChatStart,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { threadRef, runtimeMode, modelSelection } = source;
    const reportFailure = (
      failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
      fallback: string,
    ) => {
      if (isAtomCommandInterrupted(failure)) return;
      const error = squashAtomCommandFailure(failure);
      input.onError(thrownErrorMessage(error, m) ?? fallback, threadRef);
    };
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(threadRef, (targetThreadId) =>
          readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId)),
        )
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, { targetThreadId, commandId });
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        // oxlint-disable-next-line onicode/no-untranslated-copy -- stored on the server as the thread title, shared by every viewer
        title: "Side chat",
      },
    });
    const outcomeUnknown =
      fork._tag === "Failure" &&
      (isAtomCommandOutcomeUnknown(fork) || isAtomCommandInterrupted(fork));
    if (!outcomeUnknown) unconfirmedForks.write(threadRef, null);
    if (fork._tag === "Failure") {
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    // Drops the empty side chat a failed start leaves behind; one that got its message stays.
    const discard = () =>
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (!(await waitForThreadShell(targetRef))) {
      discard();
      // The resent fork's side chat was deleted since; start a new one instead.
      if (reused !== null) return start(source, content, false);
      input.onError(
        m(msg("The side chat was created, but it did not reach this client.")),
        threadRef,
      );
      return false;
    }
    const sideChat = readThreadShell(targetRef);
    if (sideChat === null) {
      input.onError(m(msg("The side chat is no longer available.")), threadRef);
      discard();
      return false;
    }
    // A reused side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat)) return start(source, content, false);
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      const { titleSeed, ...content } = message;
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          threadId: targetThreadId,
          message: { messageId: newMessageId(), role: "user", ...content },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          // The server confirms a resent command id from its receipt, so a lost reply cannot
          // restore a question it already accepted.
          resendUntilAnswered: true,
        },
      });
      if (turn._tag === "Failure") {
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        discard();
        return false;
      }
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    useRightPanelStore.getState().openThread(threadRef, targetThreadId);
    return true;
  };
  const begin = async (content: SideChatStart, sent?: SideChatSource) => {
    const source =
      sent ?? (input.threadRef ? { threadRef: input.threadRef, ...input.readSettings() } : null);
    if (!source) return false;
    if (pendingRef.current) {
      if (sent) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Side chat not started")),
            description: m(msg("Another side chat is still starting. Send again once it opens.")),
          }),
        );
      }
      return false;
    }
    pendingRef.current = true;
    return start(source, content).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    available: input.threadRef !== null,
    open: useStableCallback((message?: SideChatMessage, sent?: SideChatSource) =>
      begin(message ? { message } : {}, sent),
    ),
    openDraft: useStableCallback((draft: string) => {
      if (!input.threadRef || pendingRef.current) return false;
      void begin({ draft });
      return true;
    }),
  };
}
