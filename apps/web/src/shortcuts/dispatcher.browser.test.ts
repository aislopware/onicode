import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@onicode/contracts";
import { compileResolvedKeybindingRule } from "@onicode/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  dispatchMenuAction,
  hasCommandForKeyDown,
  registerCommands,
  runMainWindowCommand,
  registerMenuAction,
  registerShortcutContext,
} from "./dispatcher";

function bindings(entries: ReadonlyArray<[string, KeybindingCommand]>): ResolvedKeybindingsConfig {
  return entries.map(([key, command]) => ({
    command,
    shortcut: {
      key,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      modKey: false,
    },
  }));
}

const keybindings = () =>
  bindings([
    ["k", "chat.new"],
    ["j", "chat.newLocal"],
  ]);

function press(key: string): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true });
  window.dispatchEvent(event);
  return event;
}

describe("command dispatcher", () => {
  it("runs the newest scope's handler and nothing below it", () => {
    const global = vi.fn();
    const outer = vi.fn();
    const inner = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": global }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": outer }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": inner }, { keybindings }));

    press("k");

    expect(inner).toHaveBeenCalledOnce();
    expect(outer).not.toHaveBeenCalled();
    expect(global).not.toHaveBeenCalled();
  });

  it("falls through scopes that return false, skip the command, or fail their guard", () => {
    const global = vi.fn();
    const declined = vi.fn(() => false);
    const guarded = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": global }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": declined }, { keybindings }));
    stack.defer(registerCommands({ "chat.newLocal": vi.fn() }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": guarded }, { keybindings, when: () => false }));

    press("k");

    expect(guarded).not.toHaveBeenCalled();
    expect(declined).toHaveBeenCalledOnce();
    expect(global).toHaveBeenCalledOnce();
  });

  it("matches when clauses against the shown chat's context", () => {
    const command = vi.fn();
    let composerEmpty = false;
    using stack = new DisposableStack();
    stack.defer(registerShortcutContext(() => ({ composerEmpty })));
    const rule = compileResolvedKeybindingRule({
      key: "k",
      command: "chat.new",
      when: "composerEmpty",
    })!;
    stack.defer(registerCommands({ "chat.new": command }, { keybindings: () => [rule] }));

    press("k");
    expect(command).not.toHaveBeenCalled();

    composerEmpty = true;
    press("k");
    expect(command).toHaveBeenCalledOnce();
  });

  it("stops once a handler prevents default, and unregisters on cleanup", () => {
    const lower = vi.fn();
    const upper = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
      return false;
    });
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": lower }, { keybindings }));
    const unregisterUpper = registerCommands({ "chat.new": upper }, { keybindings });

    press("k");
    expect(lower).not.toHaveBeenCalled();

    unregisterUpper();
    press("k");
    expect(upper).toHaveBeenCalledOnce();
    expect(lower).toHaveBeenCalledOnce();
  });

  it.each([
    { key: "k", isComposing: true, keyCode: 75 },
    { key: "Process", code: "KeyK", isComposing: false, keyCode: 229 },
  ])("leaves a composing keydown to the IME: %o", (composition) => {
    const command = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerCommands({ "chat.new": command }, { keybindings }));

    const event = new KeyboardEvent("keydown", { ...composition, cancelable: true, bubbles: true });
    window.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(hasCommandForKeyDown(event)).toBe(false);
  });

  it("consumes a command chord pressed inside a confirmation without running its handler", () => {
    const command = vi.fn();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    const cancel = document.createElement("button");
    dialog.append(cancel);
    document.body.append(dialog);
    using stack = new DisposableStack();
    stack.defer(() => dialog.remove());
    stack.defer(registerCommands({ "chat.new": command }, { keybindings }));
    cancel.focus();

    const event = new KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true });
    cancel.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("leaves keys typed into a capturing element to that element", () => {
    const command = vi.fn();
    const early = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
    });
    const observed: boolean[] = [];
    const picture = document.createElement("div");
    picture.setAttribute("data-keybinding-capture", "");
    const surface = document.createElement("button");
    picture.append(surface);
    document.body.append(picture);
    using stack = new DisposableStack();
    stack.defer(() => picture.remove());
    stack.defer(registerCommands({ "chat.new": command }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": early }, { keybindings, capture: true }));
    stack.defer(registerCommands({}, { observe: (_event, consumed) => observed.push(consumed) }));

    const event = new KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true });
    surface.dispatchEvent(event);

    expect(command).not.toHaveBeenCalled();
    expect(early).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    expect(observed).toEqual([true]);

    press("k");
    expect(early).toHaveBeenCalledOnce();
  });

  it("gives a scope only the keys of its own window", () => {
    // A thread pop-out's composer registers after the main window's; it must not take their keys.
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    const main = vi.fn();
    const other = vi.fn();
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());
    stack.defer(registerCommands({ "chat.new": main }, { keybindings }));
    stack.defer(registerCommands({ "chat.new": other }, { keybindings, view: popout }));

    press("k");
    expect(main).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();

    popout.dispatchEvent(
      new popout.KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true }),
    );
    expect(other).toHaveBeenCalledOnce();
    expect(main).toHaveBeenCalledOnce();
  });

  it("isolates shared when-clause context between the main window and a pop-out", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    const main = vi.fn();
    const other = vi.fn();
    let mainEmpty = false;
    let popoutEmpty = true;
    const rule = compileResolvedKeybindingRule({
      key: "k",
      command: "chat.new",
      when: "composerEmpty",
    })!;
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());
    stack.defer(registerShortcutContext(() => ({ composerEmpty: mainEmpty })));
    const disposePopoutContext = registerShortcutContext(
      () => ({ composerEmpty: popoutEmpty }),
      popout,
    );
    stack.defer(disposePopoutContext);
    stack.defer(registerCommands({ "chat.new": main }, { keybindings: () => [rule] }));
    stack.defer(
      registerCommands({ "chat.new": other }, { keybindings: () => [rule], view: popout }),
    );

    press("k");
    expect(main).not.toHaveBeenCalled();

    popout.dispatchEvent(
      new popout.KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true }),
    );
    expect(other).toHaveBeenCalledOnce();

    mainEmpty = true;
    popoutEmpty = false;
    press("k");
    expect(main).toHaveBeenCalledOnce();

    const popoutEvent = new popout.KeyboardEvent("keydown", {
      key: "k",
      view: popout,
      cancelable: true,
      bubbles: true,
    });
    expect(hasCommandForKeyDown(popoutEvent)).toBe(false);
    popout.dispatchEvent(popoutEvent);
    expect(other).toHaveBeenCalledOnce();

    // When the pop-out unmounts and its context unregisters, main window still keeps its own.
    popoutEmpty = true;
    disposePopoutContext();
    popout.dispatchEvent(
      new popout.KeyboardEvent("keydown", { key: "k", cancelable: true, bubbles: true }),
    );
    expect(other).toHaveBeenCalledOnce();
    press("k");
    expect(main).toHaveBeenCalledTimes(2);

    // After full teardown, neither window retains a shared context.
    stack.dispose();
    const afterCleanup = vi.fn();
    const cleanupMain = registerCommands(
      { "chat.new": afterCleanup },
      { keybindings: () => [rule] },
    );
    press("k");
    cleanupMain();
    expect(afterCleanup).not.toHaveBeenCalled();
  });

  it("runs only the named main-window command for a key pressed in a pop-out", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    const main = vi.fn();
    const mainThread = vi.fn();
    const inPopout = vi.fn();
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());
    stack.defer(
      registerCommands({ "chat.new": main, "thread.settle": mainThread }, { keybindings }),
    );
    stack.defer(registerCommands({ "chat.new": inPopout }, { keybindings, view: popout }));
    const event = new popout.KeyboardEvent("keydown", { key: "k", cancelable: true });

    expect(runMainWindowCommand("chat.new", event)).toBe(true);
    expect(main).toHaveBeenCalledOnce();
    // Not the pop-out's own scope, and not a command of the main window's thread.
    expect(inPopout).not.toHaveBeenCalled();
    expect(mainThread).not.toHaveBeenCalled();
    expect(runMainWindowCommand("commandPalette.toggle", event)).toBe(false);
  });

  it("recognizes pop-out-realm confirmation dialogs, keybinding capture, terminal focus, and preview focus", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());

    const ran = vi.fn();
    const captureRan = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
    });
    const terminalRule = compileResolvedKeybindingRule({
      key: "t",
      command: "chat.new",
      when: "terminalFocus",
    })!;
    const previewRule = compileResolvedKeybindingRule({
      key: "p",
      command: "chat.newLocal",
      when: "previewFocus",
    })!;
    stack.defer(
      registerCommands(
        { "chat.new": ran, "chat.newLocal": ran },
        { keybindings: () => [terminalRule, previewRule], view: popout },
      ),
    );
    stack.defer(
      registerCommands(
        { "chat.new": captureRan },
        { keybindings: () => bindings([["k", "chat.new"]]), capture: true, view: popout },
      ),
    );

    // 1. Pop-out-realm terminal element sets terminalFocus=true.
    const terminalOwner = popout.document.createElement("div");
    terminalOwner.setAttribute("data-terminal-owner", "drawer");
    const terminalInput = popout.document.createElement("textarea");
    terminalOwner.append(terminalInput);
    popout.document.body.append(terminalOwner);
    terminalInput.focus();
    terminalInput.dispatchEvent(
      new popout.KeyboardEvent("keydown", { key: "t", cancelable: true, bubbles: true }),
    );
    expect(ran).toHaveBeenCalledTimes(1);

    // 2. Pop-out-realm preview element sets previewFocus=true.
    const previewHost = popout.document.createElement("div");
    previewHost.setAttribute("data-preview-panel-mode", "inline");
    const previewNode = popout.document.createElement("div");
    previewNode.tabIndex = 0;
    previewHost.append(previewNode);
    popout.document.body.append(previewHost);
    previewNode.focus();
    previewNode.dispatchEvent(
      new popout.KeyboardEvent("keydown", { key: "p", cancelable: true, bubbles: true }),
    );
    expect(ran).toHaveBeenCalledTimes(2);

    // 3. Pop-out-realm [data-keybinding-capture] prevents capture commands from consuming keys.
    const recorder = popout.document.createElement("div");
    recorder.setAttribute("data-keybinding-capture", "");
    const recorderInput = popout.document.createElement("button");
    recorder.append(recorderInput);
    popout.document.body.append(recorder);
    recorderInput.focus();
    const captureEvent = new popout.KeyboardEvent("keydown", {
      key: "k",
      cancelable: true,
      bubbles: true,
    });
    recorderInput.dispatchEvent(captureEvent);
    expect(captureRan).not.toHaveBeenCalled();
    expect(captureEvent.defaultPrevented).toBe(false);

    // 4. Pop-out-realm [role="alertdialog"] blocks capture commands, while allowing Enter on its button.
    const dialog = popout.document.createElement("div");
    dialog.setAttribute("role", "alertdialog");
    const confirmButton = popout.document.createElement("button");
    dialog.append(confirmButton);
    popout.document.body.append(dialog);
    confirmButton.focus();
    const blockedEvent = new popout.KeyboardEvent("keydown", {
      key: "k",
      cancelable: true,
      bubbles: true,
    });
    confirmButton.dispatchEvent(blockedEvent);
    expect(captureRan).not.toHaveBeenCalled();
    expect(blockedEvent.defaultPrevented).toBe(true);

    const enterRule = bindings([["enter", "chat.new"]]);
    const enterRan = vi.fn();
    stack.defer(
      registerCommands(
        { "chat.new": enterRan },
        { keybindings: () => enterRule, capture: true, view: popout },
      ),
    );
    const enterEvent = new popout.KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
      bubbles: true,
    });
    confirmButton.dispatchEvent(enterEvent);
    expect(enterRan).not.toHaveBeenCalled();
    expect(enterEvent.defaultPrevented).toBe(false);
  });

  it("routes a menu action to its newest handler", () => {
    const older = vi.fn();
    const newer = vi.fn();
    using stack = new DisposableStack();
    stack.defer(registerMenuAction("test-action", older));
    const unregisterNewer = registerMenuAction("test-action", newer);

    dispatchMenuAction("test-action");
    unregisterNewer();
    dispatchMenuAction("test-action");

    expect(newer).toHaveBeenCalledOnce();
    expect(older).toHaveBeenCalledOnce();
  });
});
