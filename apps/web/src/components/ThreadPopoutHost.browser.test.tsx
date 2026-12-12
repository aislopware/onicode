import { EnvironmentId, ThreadId } from "@onicode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@onicode/shared/keybindings";
import { useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { isOpenFavoriteEditorShortcut } from "../keybindings";
import { useOwnerWindow } from "../lib/ownerWindow";
import { useThreadPopoutStore, type ThreadPopout } from "../threadPopoutStore";
import { act, disposeWithTest, render } from "../../test/render";
import {
  OPEN_FAVORITE_EDITOR_ATTRIBUTE,
  registerOpenFavoriteEditorCommand,
} from "./chat/OpenInPickerShortcut";
import { RenderedMarkdownFind } from "./files/RenderedMarkdownFind";
import { ThreadPopoutHost } from "./ThreadPopoutHost";

function dispatchModO(target: EventTarget, view: Window & typeof globalThis): KeyboardEvent {
  const event = new view.KeyboardEvent("keydown", {
    key: "o",
    code: "KeyO",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
    view,
  });
  target.dispatchEvent(event);
  return event;
}

describe("ThreadPopoutHost editor.openFavorite registration", () => {
  it("routes editor.openFavorite to the pop-out's file-preview button, respects unavailable, and beats focused terminals", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
    using _mainCommand = disposeWithTest(registerOpenFavoriteEditorCommand());

    const frame = document.createElement("iframe");
    document.body.append(frame);
    using _frame = disposeWithTest(() => frame.remove());
    const popoutWindow = frame.contentWindow as Window & typeof globalThis;
    const chat = document.createElement("div");
    const popups = document.createElement("div");
    popoutWindow.document.body.append(chat, popups);

    const clicks: string[] = [];
    const terminalKeys: string[] = [];
    let setUnavailable: ((unavailable: boolean) => void) | null = null;

    function FakePopoutChatView() {
      const view = useOwnerWindow();
      const [unavailable, setUnavailableState] = useState(false);
      setUnavailable = setUnavailableState;
      useEffect(() => {
        // Mirrors useOpenFavoriteEditorShortcut's bubble-phase workspace fallback on view.
        const fallback = (event: KeyboardEvent) => {
          if (
            event.repeat ||
            event.defaultPrevented ||
            !isOpenFavoriteEditorShortcut(event, DEFAULT_RESOLVED_KEYBINDINGS)
          ) {
            return;
          }
          event.preventDefault();
          clicks.push("popout-workspace-fallback");
        };
        view.addEventListener("keydown", fallback);
        return () => view.removeEventListener("keydown", fallback);
      }, [view]);

      return (
        <div>
          <button
            type="button"
            {...{ [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" }}
            onClick={() => clicks.push("popout-workspace-button")}
          >
            Workspace
          </button>
          <button
            type="button"
            {...{
              [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: unavailable ? "unavailable" : "",
            }}
            disabled={unavailable}
            onClick={() => clicks.push("popout-file-preview")}
          >
            File preview
          </button>
          <textarea
            aria-label="Pop-out terminal"
            onKeyDown={(event) => {
              terminalKeys.push(event.key);
              event.preventDefault();
              event.stopPropagation();
            }}
          />
        </div>
      );
    }

    const threadRef = {
      environmentId: EnvironmentId.make("env-popout"),
      threadId: ThreadId.make("thread-popout"),
    };
    const popoutEntry: ThreadPopout = {
      key: `${threadRef.environmentId}:${threadRef.threadId}`,
      name: "oni-thread-popout:test-open-favorite",
      threadRef,
      window: popoutWindow,
      chat,
      popups,
      ChatView: FakePopoutChatView as unknown as ThreadPopout["ChatView"],
      stopMirroringStyles: () => {},
    };

    using _store = disposeWithTest(() => {
      useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
    });

    await using screen = await render(
      <>
        <button
          type="button"
          {...{ [OPEN_FAVORITE_EDITOR_ATTRIBUTE]: "" }}
          onClick={() => clicks.push("main-window-button")}
        >
          Main open
        </button>
        <ThreadPopoutHost />
      </>,
    );

    await act(async () => {
      useThreadPopoutStore.setState({ popouts: [popoutEntry] });
    });

    const terminal = popoutWindow.document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Pop-out terminal"]',
    );
    expect(terminal).not.toBeNull();
    terminal!.focus();

    // 1. Focused terminal in the pop-out must not swallow Mod+O; it clicks the pop-out's file preview button.
    let event!: KeyboardEvent;
    await act(async () => {
      event = dispatchModO(terminal!, popoutWindow);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(clicks).toEqual(["popout-file-preview"]);
    expect(terminalKeys).toEqual([]);

    // 2. Main window Mod+O still clicks only the main window's button.
    await act(async () => {
      dispatchModO(document.body, window);
    });
    expect(clicks).toEqual(["popout-file-preview", "main-window-button"]);

    // 3. data-open-favorite-editor="unavailable" in the pop-out prevents fallback to workspace root.
    await act(async () => {
      setUnavailable?.(true);
    });
    await act(async () => {
      event = dispatchModO(popoutWindow.document.body, popoutWindow);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(clicks).toEqual(["popout-file-preview", "main-window-button"]);

    // 4. Unmounting / closing the pop-out cleans up the pop-out window's capture registration.
    await screen.unmount();
    const standaloneButton = popoutWindow.document.createElement("button");
    standaloneButton.setAttribute(OPEN_FAVORITE_EDITOR_ATTRIBUTE, "");
    standaloneButton.addEventListener("click", () => clicks.push("leaked-standalone-button"));
    popoutWindow.document.body.append(standaloneButton);
    await act(async () => {
      event = dispatchModO(popoutWindow.document.body, popoutWindow);
    });
    expect(event.defaultPrevented).toBe(false);
    expect(clicks).toEqual(["popout-file-preview", "main-window-button"]);
  });

  it("installs dispatcher capture listeners before child useEffect chat capture shortcuts so dialog Markdown find wins Mod+F", async () => {
    using _platform = disposeWithTest(() => vi.restoreAllMocks());
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");

    const frame = document.createElement("iframe");
    frame.style.cssText =
      "position: fixed; left: 0; top: 0; width: 640px; height: 480px; border: 0";
    document.body.append(frame);
    using _frame = disposeWithTest(() => frame.remove());
    const popoutWindow = frame.contentWindow as Window & typeof globalThis;
    const chat = document.createElement("div");
    const popups = document.createElement("div");
    popoutWindow.document.body.append(chat, popups);

    const chatFinds: string[] = [];
    let openDialog: (() => void) | null = null;

    function PopoutChatWithDialogFind() {
      const view = useOwnerWindow();
      const [dialogOpen, setDialogOpen] = useState(false);
      openDialog = () => setDialogOpen(true);
      // Mirrors useChatShortcuts's useEffect capture listener on the pop-out window when a
      // subagent/loading chat mounts without a composer and opens a Markdown dialog later.
      useEffect(() => {
        const onChatCapture = (event: KeyboardEvent) => {
          if (event.defaultPrevented) return;
          if (event.ctrlKey && event.key.toLowerCase() === "f") {
            event.preventDefault();
            chatFinds.push("chat.find");
          }
        };
        view.addEventListener("keydown", onChatCapture, true);
        return () => view.removeEventListener("keydown", onChatCapture, true);
      }, [view]);

      return dialogOpen ? (
        <div role="dialog" aria-label="Markdown attachment">
          <button type="button">Dialog header</button>
          <RenderedMarkdownFind fileKey="dialog.md" content="dialog" rowCount={1}>
            <div data-markdown-find-row={0}>
              <p>Dialog needle content.</p>
            </div>
          </RenderedMarkdownFind>
        </div>
      ) : (
        <div>Loading thread…</div>
      );
    }

    const threadRef = {
      environmentId: EnvironmentId.make("env-popout-order"),
      threadId: ThreadId.make("thread-popout-order"),
    };
    const popoutEntry: ThreadPopout = {
      key: `${threadRef.environmentId}:${threadRef.threadId}`,
      name: "oni-thread-popout:test-capture-order",
      threadRef,
      window: popoutWindow,
      chat,
      popups,
      ChatView: PopoutChatWithDialogFind as unknown as ThreadPopout["ChatView"],
      stopMirroringStyles: () => {},
    };

    using _store = disposeWithTest(() => {
      useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
    });

    await using _screen = await render(<ThreadPopoutHost />);
    await act(async () => {
      useThreadPopoutStore.setState({ popouts: [popoutEntry] });
    });
    await act(async () => {
      openDialog?.();
    });

    const dialogHeader =
      popoutWindow.document.querySelector<HTMLButtonElement>('[role="dialog"] button')!;
    expect(dialogHeader).not.toBeNull();
    dialogHeader.focus();

    await act(async () => {
      dialogHeader.dispatchEvent(
        new popoutWindow.KeyboardEvent("keydown", {
          key: "f",
          code: "KeyF",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          view: popoutWindow,
        }),
      );
    });

    expect(chatFinds).toEqual([]);
    const searchbox = popoutWindow.document.querySelector<HTMLInputElement>(
      'input[role="searchbox"][aria-label="Find in file"]',
    );
    expect(searchbox).not.toBeNull();
    expect(popoutWindow.document.activeElement).toBe(searchbox);
  });
});
