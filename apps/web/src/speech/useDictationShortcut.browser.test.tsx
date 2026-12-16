import { DEFAULT_RESOLVED_KEYBINDINGS } from "@onicode/shared/keybindings";
import { createRef, useRef, useState, type RefObject } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../test/render";
import { ComposerStashMenu } from "../components/chat/ComposerStashMenu";
import { OwnerWindowContext } from "../lib/ownerWindow";
import { useDictationShortcut } from "./useDictationShortcut";
import { useDictationSubmissionShortcut } from "./useDictationSubmissionShortcut";

const settings = vi.hoisted(() => ({ mode: "hold" as "hold" | "auto" | "toggle" }));
vi.mock("../hooks/useSettings", () => ({ useClientSettings: () => settings.mode }));

type ShortcutInput = Parameters<typeof useDictationShortcut>[0];

function Probe({
  speech,
  targetRef,
  subscribeKeys,
  ownsFocus,
  onSubmitKey,
}: {
  speech: ShortcutInput["speech"];
  targetRef?: RefObject<HTMLElement | null>;
  subscribeKeys?: ShortcutInput["subscribeKeys"];
  ownsFocus?: () => boolean;
  onSubmitKey?: (event: KeyboardEvent) => void;
}) {
  useDictationSubmissionShortcut({
    enabled: !!onSubmitKey,
    onKeyDown: (event) => onSubmitKey?.(event),
  });
  useDictationShortcut({
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    speech,
    disabled: false,
    terminalOpen: false,
    modelPickerOpen: false,
    ...(targetRef ? { targetRef } : {}),
    ...(subscribeKeys ? { subscribeKeys, ownsFocus: ownsFocus ?? (() => true) } : {}),
  });
  return null;
}

const press = (repeat = false) =>
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "D",
      code: "KeyD",
      ctrlKey: !/Mac/i.test(navigator.platform),
      metaKey: /Mac/i.test(navigator.platform),
      shiftKey: true,
      cancelable: true,
      repeat,
    }),
  );

function actions(available: boolean, mode: typeof settings.mode = "hold") {
  settings.mode = mode;
  const stop = vi.fn(async () => {});
  return {
    available,
    state: { phase: "idle" as const, error: null, errorAction: null },
    start: vi.fn(async () => {}),
    stop,
    bindRecording: () => ({ stop, cancel: () => {} }),
    cancel: vi.fn(),
  };
}

it("stops on a new press when the OS omitted keyup, but ignores autorepeat", async () => {
  const speech = actions(true);
  await using screen = await render(<Probe speech={speech} />);
  expect(press()).toBe(false);
  expect(speech.start).toHaveBeenCalledOnce();
  await screen.rerender(
    <Probe speech={{ ...speech, state: { ...speech.state, phase: "recording" } }} />,
  );
  press(true);
  expect(speech.stop).not.toHaveBeenCalled();
  press();
  expect(speech.stop).toHaveBeenCalledOnce();
});

it("stops the draft that started a hold when the chord is released after its editor unmounts", async () => {
  const speech = actions(true);
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  await using screen = await render(<Probe speech={speech} />);
  press();
  await screen.unmount();
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  await speech.start.mock.results[0]?.value;
  expect(bound.stop).toHaveBeenCalledOnce();
  expect(speech.stop).not.toHaveBeenCalled();
});

it("cancels the draft that started a hold on Escape after another editor replaced it", async () => {
  const speech = actions(true);
  const bound = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speech.bindRecording = () => bound;
  await using screen = await render(<Probe key="first" speech={speech} />);
  press();
  await screen.rerender(<Probe key="second" speech={actions(true)} />);
  window.dispatchEvent(escape());
  expect(bound.cancel).toHaveBeenCalledOnce();
});

it("finishes a released hold after startup even if the chord was pressed again while preparing", async () => {
  const speech = actions(true);
  let finishStart!: () => void;
  const startup = new Promise<void>((resolve) => {
    finishStart = resolve;
  });
  speech.start.mockReturnValue(startup);
  await using screen = await render(<Probe speech={speech} />);
  press();
  await screen.rerender(
    <Probe speech={{ ...speech, state: { ...speech.state, phase: "preparing" } }} />,
  );
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  press();
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
  finishStart();
  await startup;
  expect(speech.start).toHaveBeenCalledOnce();
  expect(speech.stop).toHaveBeenCalledOnce();
});

it("still stops composer A's released hold when composer B starts another hold before A finishes starting", async () => {
  const speechA = actions(true);
  const boundA = { stop: vi.fn(async () => {}), cancel: vi.fn() };
  speechA.bindRecording = () => boundA;
  let finishStartA!: () => void;
  const startupA = new Promise<void>((resolve) => {
    finishStartA = resolve;
  });
  speechA.start.mockReturnValue(startupA);

  const speechB = actions(true);
  const refA = createRef<HTMLTextAreaElement>();
  const refB = createRef<HTMLTextAreaElement>();
  let activeOwner: "a" | "b" = "a";

  await using _screen = await render(
    <>
      <textarea ref={refA} />
      <textarea ref={refB} />
      <Probe
        speech={speechA}
        targetRef={refA}
        subscribeKeys={() => () => {}}
        ownsFocus={() => activeOwner === "a"}
      />
      <Probe
        speech={speechB}
        targetRef={refB}
        subscribeKeys={() => () => {}}
        ownsFocus={() => activeOwner === "b"}
      />
    </>,
  );

  // Composer A starts a hold and releases while its async probe is still pending.
  press();
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));

  // Composer B starts a hold before A's async start settles.
  activeOwner = "b";
  press();
  expect(speechB.start).toHaveBeenCalledOnce();

  // When A's start resolves, its own deferred stop must still run.
  finishStartA();
  await startupA;
  await Promise.resolve();
  expect(boundA.stop).toHaveBeenCalledOnce();

  // Clean up B's active hold.
  window.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyD" }));
});

it.each([
  { mode: "hold", heldMs: 0, stops: 1 },
  { mode: "auto", heldMs: 300, stops: 1 },
  { mode: "auto", heldMs: 299, stops: 0 },
] as const)(
  "ends a $mode press held $heldMs ms when a chord modifier is released without the letter keyup",
  async ({ mode, heldMs, stops }) => {
    const speech = actions(true, mode);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await using _screen = await render(<Probe speech={speech} />);
    using clock = vi.spyOn(performance, "now").mockReturnValue(0);
    press();
    clock.mockReturnValue(heldMs);
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", code: "AltLeft" }));
    await speech.start.mock.results[0]?.value;
    expect(speech.stop).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft" }));
    await speech.start.mock.results[0]?.value;
    expect(speech.stop).toHaveBeenCalledTimes(stops);
  },
);

const escape = () =>
  new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true });

const recording = () => ({
  ...actions(true),
  state: { phase: "recording" as const, error: null, errorAction: null },
});

it.each([
  ["a modal", "dialog"],
  ["an alert dialog", "alertdialog"],
])("lets Escape close %s opened over the recording before canceling it", async (_name, role) => {
  const speech = recording();
  const closeImage = vi.fn();
  await using screen = await render(
    <>
      <Probe speech={speech} />
      <div
        role={role}
        aria-modal="true"
        aria-label="Expanded image"
        onKeyDown={(event) => {
          if (event.key === "Escape") closeImage();
        }}
      >
        <button type="button">Close</button>
      </div>
    </>,
  );
  const close = screen.getByRole("button", { name: "Close" }).element();
  if (!(close instanceof HTMLElement)) throw new Error("expected the image dialog's button");
  close.focus();
  close.dispatchEvent(escape());
  expect(speech.cancel).not.toHaveBeenCalled();
  expect(closeImage).toHaveBeenCalledTimes(1);
});

it("cancels the recording on Escape outside other shown dictation editors", async () => {
  const speech = recording();
  const reviewRef = createRef<HTMLTextAreaElement>();
  const commentRef = createRef<HTMLTextAreaElement>();
  await using screen = await render(
    <>
      <Probe speech={speech} targetRef={reviewRef} />
      <Probe speech={actions(true)} targetRef={commentRef} />
      <input aria-label="Search" />
      <div role="dialog" aria-label="Pull request">
        <textarea aria-label="Review" ref={reviewRef} />
        <div hidden>
          <textarea aria-label="Comment" ref={commentRef} />
        </div>
        <button type="button">Submit</button>
      </div>
    </>,
  );
  for (const control of [
    screen.getByRole("textbox", { name: "Search" }).element(),
    screen.getByRole("button", { name: "Submit" }).element(),
  ]) {
    if (!(control instanceof HTMLElement)) throw new Error("expected a focusable control");
    control.focus();
    control.dispatchEvent(escape());
  }
  expect(speech.cancel).toHaveBeenCalledTimes(2);
});

it("ignores a relayed blur from another shortcut target while the composer holds dictation", async () => {
  const composerSpeech = actions(true);
  const previewSpeech = actions(true);
  let blurPreview: (() => void) | undefined;
  const subscribePreviewKeys: ShortcutInput["subscribeKeys"] = (handlers) => {
    blurPreview = handlers.blur;
    return () => {
      blurPreview = undefined;
    };
  };
  await using _screen = await render(
    <>
      <Probe speech={composerSpeech} />
      <Probe speech={previewSpeech} subscribeKeys={subscribePreviewKeys} ownsFocus={() => false} />
    </>,
  );

  expect(press()).toBe(false);
  expect(composerSpeech.start).toHaveBeenCalledOnce();
  blurPreview?.();
  await Promise.resolve();
  expect(composerSpeech.stop).not.toHaveBeenCalled();

  window.dispatchEvent(new KeyboardEvent("keyup", { key: "D", code: "KeyD" }));
  await vi.waitFor(() => expect(composerSpeech.stop).toHaveBeenCalledOnce());
});

function SubmissionProbe({
  onKeyDown,
  background = false,
  layout = "split",
}: {
  onKeyDown: (event: KeyboardEvent) => void;
  background?: boolean;
  layout?: "split" | "maximized" | "sheet";
}) {
  useDictationSubmissionShortcut({ enabled: true, background, onKeyDown });
  const sidePane = (
    <div data-side-chat-pane="">
      <div data-testid="side-timeline" tabIndex={0} />
    </div>
  );
  return (
    <>
      <div
        data-testid="timeline"
        tabIndex={0}
        {...(layout === "maximized" ? { "data-chat-column-maximized-away": "true" } : {})}
      >
        <button type="button">Copy</button>
        <input aria-label="Search" />
        <span role="link" tabIndex={0}>
          Docs
        </span>
      </div>
      {layout === "sheet" ? (
        <div data-slot="sheet-popup" data-open="">
          {sidePane}
        </div>
      ) : (
        sidePane
      )}
      <div data-terminal-owner="drawer">
        <div data-testid="terminal" tabIndex={0} />
      </div>
    </>
  );
}

it.each([
  { composer: "main", focus: "timeline", layout: "split", submits: true },
  { composer: "main", focus: "side-timeline", layout: "split", submits: false },
  { composer: "main", focus: "terminal", layout: "split", submits: false },
  { composer: "main", focus: "page", layout: "split", submits: true },
  { composer: "main", focus: "page", layout: "maximized", submits: false },
  { composer: "main", focus: "timeline", layout: "sheet", submits: false },
  { composer: "side", focus: "timeline", layout: "split", submits: false },
  { composer: "side", focus: "side-timeline", layout: "split", submits: true },
  { composer: "side", focus: "page", layout: "split", submits: false },
  { composer: "side", focus: "side-timeline", layout: "maximized", submits: true },
  { composer: "side", focus: "side-timeline", layout: "sheet", submits: true },
] as const)(
  "$composer composer dictation Enter with $focus focused ($layout) submits: $submits",
  async ({ composer, focus, layout, submits }) => {
    const onKeyDown = vi.fn();
    await using screen = await render(
      <SubmissionProbe onKeyDown={onKeyDown} background={composer === "side"} layout={layout} />,
    );
    if (focus === "page") (document.activeElement as HTMLElement | null)?.blur();
    else (screen.getByTestId(focus).element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    expect(onKeyDown).toHaveBeenCalledTimes(submits ? 1 : 0);
  },
);

it("leaves dictation Enter to a focused button, link or field", async () => {
  const onKeyDown = vi.fn();
  await using screen = await render(<SubmissionProbe onKeyDown={onKeyDown} />);
  (screen.getByRole("button", { name: "Copy" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  (screen.getByRole("link", { name: "Docs" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  (screen.getByRole("textbox", { name: "Search" }).element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  expect(onKeyDown).not.toHaveBeenCalled();
});

function StashComposer({ speech }: { speech: ShortcutInput["speech"] }) {
  const formRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <>
      <Probe speech={speech} />
      <button type="button">Thread row</button>
      <form ref={formRef}>
        <textarea aria-label="Composer" />
        <button type="button">Stop voice input</button>
      </form>
      {open && (
        <ComposerStashMenu
          composerFormRef={formRef}
          entries={[]}
          stashShortcutLabel={null}
          onClose={() => setOpen(false)}
          onRestore={() => {}}
          onDelete={() => {}}
        />
      )}
    </>
  );
}

it.each([
  ["textbox", "Composer"],
  ["button", "Stop voice input"],
] as const)(
  "closes the open stash drawer on Escape from the %s %s before cancelling dictation",
  async (role, name) => {
    const speech = recording();
    await using screen = await render(<StashComposer speech={speech} />);
    const control = screen.getByRole(role, { name }).element() as HTMLElement;
    await act(async () => control.focus());
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("list", { name: "Stashed prompts" }))
      .not.toBeInTheDocument();
    expect(speech.cancel).not.toHaveBeenCalled();
    await act(async () => control.focus());
    await userEvent.keyboard("{Escape}");
    expect(speech.cancel).toHaveBeenCalledOnce();
  },
);

it("cancels dictation on Escape from a control the open stash drawer does not serve", async () => {
  const speech = recording();
  await using screen = await render(<StashComposer speech={speech} />);
  const row = screen.getByRole("button", { name: "Thread row" }).element() as HTMLElement;
  await act(async () => row.focus());
  await userEvent.keyboard("{Escape}");
  expect(speech.cancel).toHaveBeenCalledOnce();
  await expect.element(screen.getByRole("list", { name: "Stashed prompts" })).toBeInTheDocument();
});

it("leaves Escape to an open find bar unless the terminal has focus outside it", async () => {
  const speech = recording();
  await using screen = await render(
    <>
      <Probe speech={speech} />
      <div data-thread-find-bar>
        <input aria-label="Find in thread" />
      </div>
      <input aria-label="Thread row" />
      <div data-terminal-owner="drawer">
        <textarea aria-label="Terminal" />
        <div role="search">
          <input aria-label="Find in terminal" />
        </div>
      </div>
    </>,
  );
  for (const [name, cancels] of [
    ["Thread row", 0],
    ["Terminal", 1],
    ["Find in terminal", 1],
  ] as const) {
    const control = screen.getByLabelText(name).element() as HTMLElement;
    control.focus();
    control.dispatchEvent(escape());
    expect(speech.cancel).toHaveBeenCalledTimes(cancels);
  }
});

it("routes pop-out Escape to dictation and leaves Enter to the focused editor", async () => {
  const view = window.open("about:blank", "", "popup,width=480,height=320");
  if (!view) throw new Error("expected a pop-out window");
  using _popout = { [Symbol.dispose]: () => view.close() };
  const submit = vi.fn();
  const speech = recording();
  await using _screen = await render(
    <OwnerWindowContext value={view}>
      <Probe speech={speech} onSubmitKey={submit} />
    </OwnerWindowContext>,
  );
  const field = view.document.createElement("textarea");
  view.document.body.append(field);
  const Key = (view as typeof window).KeyboardEvent;
  view.document.body.dispatchEvent(new Key("keydown", { key: "Enter", bubbles: true }));
  expect(submit).toHaveBeenCalledTimes(1);
  field.focus();
  field.dispatchEvent(new Key("keydown", { key: "Enter", bubbles: true }));
  expect(submit).toHaveBeenCalledTimes(1);
  const cancel = new Key("keydown", { key: "Escape", bubbles: true, cancelable: true });
  expect(field.dispatchEvent(cancel)).toBe(false);
  expect(speech.cancel).toHaveBeenCalledOnce();
});
