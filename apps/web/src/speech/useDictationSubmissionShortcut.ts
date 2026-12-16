import { useEffect, useRef } from "react";

import { isElementOfAnyWindow, useOwnerWindow } from "../lib/ownerWindow";
import { isCommandPaletteOpen } from "../commandPaletteBus";
import { shouldRedirectInputToComposer } from "../components/chat/composerFocusRedirect";
import { isInSideChatPane, SIDE_CHAT_PANE_SELECTOR } from "../lib/sideChatPane";
import { getTerminalFocusOwner } from "../lib/terminalFocus";

/** The focused editor handles its own keys, including Enter in a mention menu. */
export function useDictationSubmissionShortcut(input: {
  enabled: boolean;
  /** A side chat's composer, which takes Enter only from focus inside its own pane. */
  background?: boolean;
  onKeyDown(event: KeyboardEvent): void;
}) {
  const view = useOwnerWindow();
  const latest = useRef(input);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- publishes committed inputs to the window keydown listener
  useEffect(() => {
    latest.current = input;
  });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes to window keydown while dictation owns submission
  useEffect(() => {
    if (!input.enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isCommandPaletteOpen()) return;
      if (getTerminalFocusOwner() !== null) return;
      const target = event.target;
      if (!isElementOfAnyWindow(target)) return;
      const background = latest.current.background ?? false;
      // Focus on the page itself is outside every side pane, so it belongs to the main chat.
      const owned =
        isInSideChatPane(target) === background &&
        // Focus parked on the chat itself, such as the timeline, belongs to the composer.
        shouldRedirectInputToComposer(
          event,
          background ? target.closest(SIDE_CHAT_PANE_SELECTOR) : null,
        );
      if (owned) latest.current.onKeyDown(event);
    };
    view.addEventListener("keydown", onKeyDown, true);
    return () => view.removeEventListener("keydown", onKeyDown, true);
  }, [input.enabled, view]);
}
