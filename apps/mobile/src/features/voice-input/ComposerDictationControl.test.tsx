import type { VoiceInputState } from "@onicode/client-runtime/voice-input";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AccessibilityInfo: { sendAccessibilityEvent: vi.fn() },
  Linking: { openSettings: vi.fn() },
  Platform: { OS: "ios" },
  Pressable: (props: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }) => (
    <button
      type="button"
      aria-label={props.accessibilityLabel}
      disabled={props.disabled}
      onClick={props.onPress}
    >
      {props.children}
    </button>
  ),
  Text: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  },
  Easing: { out: () => () => 0, inOut: () => () => 0, cubic: () => 0, quad: () => 0 },
  ReduceMotion: { System: "system" },
  useAnimatedStyle: () => ({}),
  useDerivedValue: (fn: () => unknown) => ({ value: fn() }),
  useReducedMotion: () => false,
  withTiming: (value: unknown) => value,
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: () => void) => fn(),
}));
vi.mock("../../components/ComposerSurface", () => ({
  ComposerSurface: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../../components/ui/AppActivityIndicator", () => ({
  AppActivityIndicator: () => <span data-spinner="true" />,
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => <span data-symbol={props.name} />,
}));
vi.mock("../../components/ui/useAndroidControlSizing", () => ({
  useAndroidControlSizing: () => ({ scale: 1 }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: () => ({ session: { showSilenceNote: () => false } }),
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: vi.fn() }),
}));
vi.mock("../layout/workspace-inspector-sheet", async () => {
  const { createContext } = await import("react");
  return { InspectorSheetContext: createContext(null) };
});
vi.mock("./VoiceInputProvider", () => ({
  voiceInputAtom: {},
}));

import { ComposerDictationButton, ComposerDictationCancelAction } from "./ComposerDictationControl";
import { resolveVoiceComposerPresentation } from "./voiceInputPresentation";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderControls(
  state: VoiceInputState,
  handlers: { onStart: () => void; onStop: () => void; onCancel: () => void },
) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
  });
  const presentation = resolveVoiceComposerPresentation(state);
  act(() => {
    root.render(
      <>
        <ComposerDictationCancelAction state={state} onCancel={handlers.onCancel} />
        <ComposerDictationButton
          state={state}
          statusLabel={presentation.statusLabel}
          isAvailable
          onStart={handlers.onStart}
          onStop={handlers.onStop}
          onCancel={handlers.onCancel}
        />
      </>,
    );
  });
  return container;
}

it("offers Cancel dictation alongside Stop while recording and invokes onCancel without onStop", () => {
  const onStart = vi.fn();
  const onStop = vi.fn();
  const onCancel = vi.fn();
  const container = renderControls(
    { phase: "recording", error: null, errorAction: null },
    { onStart, onStop, onCancel },
  );

  const cancel = container.querySelector<HTMLButtonElement>(
    'button[aria-label="Cancel dictation"]',
  );
  const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop voice input"]');
  expect(cancel).not.toBeNull();
  expect(stop).not.toBeNull();

  act(() => cancel!.click());
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onStop).not.toHaveBeenCalled();

  act(() => stop!.click());
  expect(onStop).toHaveBeenCalledOnce();
});

it("hides Cancel dictation when idle and keeps it available while preparing or transcribing", () => {
  const handlers = { onStart: vi.fn(), onStop: vi.fn(), onCancel: vi.fn() };
  const idle = renderControls({ phase: "idle", error: null, errorAction: null }, handlers);
  expect(idle.querySelector('button[aria-label="Cancel dictation"]')).toBeNull();

  for (const phase of ["preparing", "transcribing", "post-processing"] as const) {
    const busy = renderControls({ phase, error: null, errorAction: null }, handlers);
    expect(busy.querySelector('button[aria-label="Cancel dictation"]')).not.toBeNull();
  }
});
