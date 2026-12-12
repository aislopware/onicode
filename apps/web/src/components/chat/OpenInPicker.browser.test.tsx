import { AuthOrchestrationOperateScope, EnvironmentId, type EditorId } from "@onicode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@onicode/shared/keybindings";
import { AsyncResult } from "effect/reactivity";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render as renderUi } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import type { RemoteOpenState } from "../../remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  clientEditors: ["vscode"] as readonly EditorId[],
  run: vi.fn(),
  openUrl: vi.fn(),
  setPreferred: vi.fn(),
  markHintSeen: vi.fn(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId);
  return {
    ...(await importOriginal()),
    readEnvironmentScope: readEnvironmentScope as never,
    useEnvironmentScope: ((environmentId: string, scope: string) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(environmentId, scope),
      )) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("../../state/environments"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironment: (() => ({ label: "Test host" })) as never,
}));
vi.mock(import("../../editorPreferences"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    usePreferredEditor: (available: readonly EditorId[]) => {
      const [preferred, setPreferred] = actual.usePreferredEditor(available);
      const recordPreferred: typeof setPreferred = (editor) => {
        state.setPreferred(editor);
        setPreferred(editor);
      };
      return [preferred, recordPreferred] as const;
    },
  };
});
vi.mock(import("../../remoteOpen"), async (importOriginal) => ({
  ...(await importOriginal()),
  useRemoteOpenState: () => state.remote,
  useRemoteCapableEditors: () => state.clientEditors,
  useRemoteOpenHint: () => [false, state.markHintSeen] as const,
  openRemoteEditorUrl: state.openUrl,
}));

import { OpenInPicker } from "./OpenInPicker";
import type { FileManagerAction } from "./OpenInPicker.logic";
import {
  registerOpenFavoriteEditorCommand,
  useOpenFavoriteEditorShortcut,
} from "./OpenInPickerShortcut";

const primary = EnvironmentId.make("primary");
const selected = EnvironmentId.make("selected");
const editors: readonly EditorId[] = ["vscode"];

async function setup() {
  state.allowed.clear();
  state.remote = { mode: "local-exec" };
  state.clientEditors = editors;
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openUrl.mockReset().mockResolvedValue(true);
  state.setPreferred.mockReset();
  state.markHintSeen.mockReset();
  state.listeners.clear();
  window.localStorage.clear();

  await using stack = new AsyncDisposableStack();
  const _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  stack.use(_platform);
  const _storage = { [Symbol.dispose]: () => window.localStorage.clear() };
  stack.use(_storage);
  // The app registers this command at startup (appInit).
  const _openFavorite = { [Symbol.dispose]: registerOpenFavoriteEditorCommand() };
  stack.use(_openFavorite);
  const screen = stack.use(await renderUi(null));
  async function renderPicker(
    availableEditors: readonly EditorId[] = editors,
    panel = false,
    {
      openInCwd = "/work/project",
      fileManagerAction = "open" as FileManagerAction,
      withFallback = false,
    } = {},
  ) {
    await act(async () => {
      for (const listener of state.listeners) listener();
      const node = (
        <>
          <OpenInPicker
            environmentId={selected}
            keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
            availableEditors={availableEditors}
            openInCwd={openInCwd}
            fileManagerAction={fileManagerAction}
            displayMode={panel ? "panel" : "toolbar"}
            compact={!panel}
          />
          {withFallback ? <FavoriteEditorFallback availableEditors={availableEditors} /> : null}
        </>
      );
      await screen.rerender(node);
    });
  }

  function byLabel(label: string) {
    const element = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(element, label).not.toBeNull();
    return element!;
  }

  const primaryButton = () => byLabel("Open file in preferred editor");
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  async function click(element: HTMLElement) {
    await act(async () => element.click());
  }

  async function pressOpenFavorite(mac = false) {
    const event = new KeyboardEvent("keydown", {
      key: "o",
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => document.body.dispatchEvent(event));
    return event;
  }

  function FavoriteEditorFallback({
    availableEditors = editors,
    openInCwd = "/work/project",
  }: {
    availableEditors?: ReadonlyArray<EditorId>;
    openInCwd?: string;
  }) {
    useOpenFavoriteEditorShortcut({
      enabled: true,
      environmentId: selected,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      availableEditors,
      openInCwd,
    });
    return null;
  }

  const environment = stack.move();
  return {
    screen,
    renderPicker,
    byLabel,
    primaryButton,
    menuItems,
    click,
    pressOpenFavorite,
    FavoriteEditorFallback,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

describe("host editor access", () => {
  it("uses the selected grant for both the button and a retained shortcut", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    // Revoke without rerendering to exercise execution-time grant checks.
    state.allowed.delete(selected);
    state.allowed.add(primary);
    await click(primaryButton());
    // The shortcut is consumed and opens nothing once the grant is gone.
    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.setPreferred).not.toHaveBeenCalled();

    await renderPicker();
    expect(primaryButton().disabled).toBe(true);
    expect(byLabel("Choose editor").disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
  });
});

describe("previewed file targets", () => {
  it("opens a file whose name ends in a number as an exact path", async () => {
    await using fixture = await setup();
    const {
      screen,
      renderPicker,
      primaryButton,
      click,
      pressOpenFavorite,
      FavoriteEditorFallback,
    } = fixture;
    state.allowed.add(selected);
    const exact = {
      environmentId: selected,
      input: { cwd: "/work/report.txt:12", editor: "vscode", position: {} },
    };

    await renderPicker(editors, false, { openInCwd: "/work/report.txt:12" });
    await click(primaryButton());
    expect(state.run).toHaveBeenLastCalledWith(exact);

    state.run.mockClear();
    await act(async () =>
      screen.rerender(<FavoriteEditorFallback openInCwd="/work/report.txt:12" />),
    );
    await pressOpenFavorite();
    expect(state.run).toHaveBeenLastCalledWith(exact);
  });
});

describe("no detected editor", () => {
  it("keeps an icon on the compact open button", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton } = fixture;
    state.allowed.add(selected);
    state.clientEditors = [];

    await renderPicker([]);
    expect(primaryButton().querySelector("svg")).not.toBeNull();
  });
});

describe("pop-out window favorite editor shortcut", () => {
  it("clicks the pop-out file-preview button, honors unavailable, and beats focused terminals without affecting the main window", async () => {
    await using fixture = await setup();
    const { screen, FavoriteEditorFallback } = fixture;
    state.allowed.add(selected);

    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    const popoutHost = document.createElement("div");
    popout.document.body.append(popoutHost);
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());
    stack.defer(registerOpenFavoriteEditorCommand(popout));

    const terminalKeys: string[] = [];
    const renderBoth = async ({
      availableEditors,
      fileManagerAction,
    }: {
      availableEditors: readonly EditorId[];
      fileManagerAction: FileManagerAction;
    }) => {
      await act(async () => {
        for (const listener of state.listeners) listener();
        await screen.rerender(
          <>
            <OpenInPicker
              environmentId={selected}
              keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
              availableEditors={availableEditors}
              openInCwd="/work/main-project"
              compact
            />
            {createPortal(
              <OwnerWindowContext value={popout}>
                <OpenInPicker
                  environmentId={selected}
                  keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
                  availableEditors={availableEditors}
                  openInCwd="/work/popout-project"
                  compact
                />
                <OpenInPicker
                  environmentId={selected}
                  keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
                  availableEditors={availableEditors}
                  openInCwd="/work/popout-project/README.md"
                  openInCwdIsFile
                  compact
                  fileManagerAction={fileManagerAction}
                />
                <FavoriteEditorFallback
                  availableEditors={availableEditors}
                  openInCwd="/work/popout-project"
                />
                <textarea
                  aria-label="Pop-out terminal"
                  onKeyDown={(event) => {
                    terminalKeys.push(event.key);
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                />
              </OwnerWindowContext>,
              popoutHost,
            )}
          </>,
        );
      });
    };

    const pressIn = async (target: EventTarget, view: Window & typeof globalThis) => {
      const event = new view.KeyboardEvent("keydown", {
        key: "o",
        code: "KeyO",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
        view,
      });
      await act(async () => target.dispatchEvent(event));
      return event;
    };

    // 1. Focused terminal in the pop-out must not swallow Mod+O; it opens the pop-out file preview.
    await renderBoth({ availableEditors: editors, fileManagerAction: "open" });
    const terminal = popout.document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Pop-out terminal"]',
    )!;
    terminal.focus();
    const popoutEvent = await pressIn(terminal, popout);
    expect(popoutEvent.defaultPrevented).toBe(true);
    expect(terminalKeys).toEqual([]);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/popout-project/README.md", editor: "vscode", position: {} },
    });

    // 2. Main window Mod+O still opens the main window's picker target.
    state.run.mockClear();
    const mainEvent = await pressIn(document.body, window);
    expect(mainEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/main-project", editor: "vscode", position: {} },
    });

    // 3. fileManagerAction="unavailable" in the pop-out consumes Mod+O instead of falling back to workspace root.
    state.run.mockClear();
    window.localStorage.clear();
    await renderBoth({ availableEditors: ["file-manager"], fileManagerAction: "unavailable" });
    const unavailableEvent = await pressIn(popout.document.body, popout);
    expect(unavailableEvent.defaultPrevented).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
  });
});
