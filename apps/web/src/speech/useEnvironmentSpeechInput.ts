import { translatableMessage } from "@onicode/client-runtime/errors";
import {
  cancelEnvironmentSpeechModelDownload,
  downloadEnvironmentSpeechModel,
  getEnvironmentSpeechModels,
  getEnvironmentSpeechStatus,
  getSpeechModelDownloadOutcome,
  prewarmEnvironmentSpeech,
  selectEnvironmentSpeechModel,
  VoiceTranscriptionError,
  voiceInputBlocksSubmission,
} from "@onicode/client-runtime/voice-input";
import type { PreparedConnection } from "@onicode/client-runtime/connection";
import { AuthOrchestrationOperateScope, CLOUD_SPEECH_LABELS } from "@onicode/contracts";
import type {
  EnvironmentId,
  EnvironmentSpeechModel,
  EnvironmentSpeechStatus,
  ProjectId,
  SpeechBenchmarkTier,
} from "@onicode/contracts";
import { resolveProjectSettings } from "@onicode/shared/projectSettings";
import { chooseSetupSpeechModel, encodeSpeechWav } from "@onicode/shared/speech";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { toastManager } from "../components/ui/toast";

import {
  useClientSettings,
  useClientSettingsHydrated,
  useEnvironmentSettings,
} from "../hooks/useSettings";
import { useIsClientHostEnvironment } from "../state/clientHostEnvironment";
import { useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { useEnvironmentScope, usePreparedConnection } from "../state/session";
import { useAppleSpeechLocales } from "./appleSpeech";
import { preferredSpeechLanguages } from "./preferredSpeechLanguages";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  bindAudioGrant,
  chooseAudioDestination,
  useAudioChoice,
  useRawAudioChoice,
} from "./voiceConsent";
import {
  IDLE_VOICE_STATE,
  presentVoiceOwner,
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  type VoiceInputSessionActivity,
  type VoiceInputTarget,
} from "./voiceInputSession";

/** A product name, shown untranslated. */
export const APPLE_SPEECH_LABEL = "Apple Speech";

const INITIAL_SETUP = {
  open: false,
  step: 0,
  model: null as EnvironmentSpeechModel | null,
  language: null as string | null,
  downloading: false,
  /** The download runs without the dialog and reports its progress beside the mic. */
  inline: false,
  catalogFailed: false,
  error: null as string | null,
  /** Hook instance currently allowed to render the modal `<VoiceInputSetup>` dialog. */
  dialogHostId: null as symbol | null,
  /** Editor `ownerKey` that opened a non-inline setup flow (`null` for destination-wide inline setup). */
  ownerKey: null as string | null,
};

type SpeechSetupState = typeof INITIAL_SETUP;

type SpeechSetupHost = {
  readonly id: symbol;
  readonly ownerKey: string;
  readonly inlineSetup: boolean;
  readonly presented: boolean;
};

type PublishedStatus = {
  readonly seq: number;
  readonly value: EnvironmentSpeechStatus | null;
};

type SpeechSetupStore = {
  state: SpeechSetupState;
  requestId: number;
  latestStatus: PublishedStatus | null;
  pollTimer: number | null;
  pollRefreshing: boolean;
  pollPrepared: PreparedConnection | null;
  pollGrantActive: (() => boolean) | null;
  readonly hosts: Map<symbol, SpeechSetupHost>;
  readonly listeners: Set<() => void>;
};

let statusSequence = 0;

function nextStatusSequence(): number {
  statusSequence += 1;
  return statusSequence;
}

// Model setup downloads belong to the transcription destination, not one mounted composer instance,
// so switching between drafts and threads (which remounts ChatComposer) preserves progress, toasts,
// and failure dialogs while keeping modal dialog ownership and polling single-instance.
const setupStores = new WeakMap<PreparedConnection, Map<string, SpeechSetupStore>>();

function getSetupStore(
  prepared: PreparedConnection | null,
  grantId: string | null,
): SpeechSetupStore | null {
  if (!prepared || !grantId) return null;
  let byGrant = setupStores.get(prepared);
  if (!byGrant) {
    byGrant = new Map();
    setupStores.set(prepared, byGrant);
  }
  let store = byGrant.get(grantId);
  if (!store) {
    store = {
      state: INITIAL_SETUP,
      requestId: 0,
      latestStatus: null,
      pollTimer: null,
      pollRefreshing: false,
      pollPrepared: null,
      pollGrantActive: null,
      hosts: new Map(),
      listeners: new Set(),
    };
    byGrant.set(grantId, store);
  }
  return store;
}

function notifySetupStore(store: SpeechSetupStore): void {
  for (const listener of store.listeners) listener();
}

function pickDialogHostId(store: SpeechSetupStore, preferredHostId: symbol | null): symbol | null {
  if (preferredHostId !== null && store.hosts.has(preferredHostId)) return preferredHostId;
  let presentedFallback: symbol | null = null;
  let anyFallback: symbol | null = null;
  for (const host of store.hosts.values()) {
    if (host.inlineSetup && host.presented) return host.id;
    if (presentedFallback === null && host.presented) presentedFallback = host.id;
    if (anyFallback === null) anyFallback = host.id;
  }
  return presentedFallback ?? anyFallback;
}

function stopSetupPolling(store: SpeechSetupStore): void {
  if (store.pollTimer !== null) {
    window.clearInterval(store.pollTimer);
    store.pollTimer = null;
  }
}

function syncSetupPolling(store: SpeechSetupStore): void {
  const shouldPoll =
    store.listeners.size > 0 &&
    store.state.downloading &&
    (store.state.open || store.state.inline) &&
    store.state.model !== null &&
    store.pollPrepared !== null &&
    store.pollGrantActive !== null;
  if (!shouldPoll) {
    stopSetupPolling(store);
    return;
  }
  if (store.pollTimer !== null) return;
  store.pollTimer = window.setInterval(() => {
    if (store.pollRefreshing) return;
    const prepared = store.pollPrepared;
    const grantActive = store.pollGrantActive;
    const modelId = store.state.model?.id;
    const request = store.requestId;
    if (!prepared || !grantActive || !modelId || !store.state.downloading || !grantActive()) {
      stopSetupPolling(store);
      return;
    }
    store.pollRefreshing = true;
    void runEnvironmentSpeech(getEnvironmentSpeechModels(prepared))
      .then((result) => {
        if (
          store.requestId !== request ||
          !grantActive() ||
          !store.state.downloading ||
          store.state.model?.id !== modelId
        ) {
          return;
        }
        const model = result.models.find((candidate) => candidate.id === modelId) ?? null;
        if (model) {
          updateSetupStore(store, (current) =>
            current.downloading && current.model?.id === modelId
              ? {
                  ...current,
                  model: { ...model, recommended: current.model?.recommended ?? false },
                }
              : current,
          );
        }
      })
      .catch(() => undefined)
      .finally(() => {
        store.pollRefreshing = false;
      });
  }, 1_000);
}

function updateSetupStore(
  store: SpeechSetupStore,
  updater: SpeechSetupState | ((current: SpeechSetupState) => SpeechSetupState),
) {
  const next = typeof updater === "function" ? updater(store.state) : updater;
  if (next === store.state) return;
  store.state = next;
  syncSetupPolling(store);
  notifySetupStore(store);
}

function publishSetupStatus(
  store: SpeechSetupStore,
  next: EnvironmentSpeechStatus,
  seq: number,
): boolean {
  if (store.latestStatus !== null && seq < store.latestStatus.seq) return false;
  store.latestStatus = { seq, value: next };
  notifySetupStore(store);
  return true;
}

function nextSetupRequest(store: SpeechSetupStore): number {
  store.requestId += 1;
  return store.requestId;
}

function isCurrentSetupRequest(store: SpeechSetupStore, request: number): boolean {
  return store.requestId === request;
}

function setSetupPollingTarget(
  store: SpeechSetupStore,
  prepared: PreparedConnection | null,
  grantActive: (() => boolean) | null,
): void {
  store.pollPrepared = prepared;
  store.pollGrantActive = grantActive;
  syncSetupPolling(store);
}

function resetIdleSetupStore(store: SpeechSetupStore, ownerKey: string): void {
  if (store.state.downloading || store.state.inline) return;
  if (store.state.ownerKey !== ownerKey) return;
  store.requestId += 1;
  updateSetupStore(store, INITIAL_SETUP);
}

function registerSetupHost(store: SpeechSetupStore, host: SpeechSetupHost): () => void {
  store.hosts.set(host.id, host);
  // If a destination-wide download or failure was left without a mounted host, hand it to the first mount.
  if (store.state.open && store.state.dialogHostId === null) {
    updateSetupStore(store, (current) => ({ ...current, dialogHostId: host.id }));
  }
  return () => {
    store.hosts.delete(host.id);
    if (store.state.dialogHostId !== host.id) return;
    if (store.state.open && (store.state.downloading || store.state.ownerKey === null)) {
      const nextHostId = pickDialogHostId(store, null);
      updateSetupStore(store, (current) => ({ ...current, dialogHostId: nextHostId }));
    } else if (!store.state.downloading && !store.state.inline) {
      store.requestId += 1;
      updateSetupStore(store, INITIAL_SETUP);
    }
  };
}

function subscribeSetupStore(store: SpeechSetupStore | null, listener: () => void) {
  if (!store) return () => {};
  store.listeners.add(listener);
  syncSetupPolling(store);
  return () => {
    store.listeners.delete(listener);
    syncSetupPolling(store);
  };
}

// Every mounted editor shares one status probe per destination; starting a recording refreshes it.
type SpeechStatusProbe = {
  readonly seq: number;
  readonly promise: Promise<EnvironmentSpeechStatus>;
};
const statusProbes = new WeakMap<PreparedConnection, SpeechStatusProbe>();
function probeSpeechStatus(prepared: PreparedConnection, refresh = false): SpeechStatusProbe {
  const cached = refresh ? undefined : statusProbes.get(prepared);
  if (cached) return cached;
  const seq = nextStatusSequence();
  const promise = runEnvironmentSpeech(getEnvironmentSpeechStatus(prepared));
  const entry: SpeechStatusProbe = { seq, promise };
  statusProbes.set(prepared, entry);
  promise.catch(() => {
    if (statusProbes.get(prepared) === entry) statusProbes.delete(prepared);
  });
  return entry;
}

// A mic press that granted the local destination is dropped if recording cannot start this soon.
const GRANT_RESUME_WINDOW_MS = 5_000;

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

export type VoiceInputPersistentDraft = {
  readonly readStoredText: () => string | null;
  readonly commitStoredText: (text: string) => void;
  readonly open: () => void;
  /** The stored draft moved on, such as by a promotion, before the editor re-rendered. */
  readonly retired?: (() => boolean) | undefined;
};

type HookInput = {
  /** Model support gates starting a recording. The same draft can still finish it after a switch. */
  readonly acceptsAudio?: boolean;
  readonly attachAudio?: ((wav: Uint8Array<ArrayBuffer>) => Promise<void>) | undefined;
  /** The draft's own environment. Optional transcript cleanup runs there, never on the audio destination. */
  readonly environmentId: EnvironmentId;
  /** The draft's project: its vocabulary on that environment and its name become recognition hints. */
  readonly projectId?: ProjectId | null | undefined;
  readonly projectName?: string | null | undefined;
  readonly ownerKey: string;
  readonly disabled?: boolean | undefined;
  /**
   * Until a destination is chosen, voice input is offered and its first gesture opens Voice
   * settings. False hides it instead, for editors whose draft would not survive the navigation.
   */
  readonly offerSetup?: boolean | undefined;
  /** The editor shows a first-use model download beside its mic, so setup skips the dialog. */
  readonly inlineSetup?: boolean | undefined;
  /** False for editors that do not show live text, sparing them its updates and the stream's partial text. */
  readonly readsActivity?: boolean | undefined;
  readonly allowDraftEdits?: boolean;
  /** True for editors that draw the microphone level from this hook; each level re-renders them. */
  readonly readsLevel?: boolean | undefined;
  /** False keeps the transcript off the cleanup provider even when cleanup is on; the model test uses it. */
  readonly cleanup?: boolean | undefined;
  readonly waitForDraft?: VoiceInputTarget["waitForDraft"];
  readonly waitForSubmission?: VoiceInputTarget["waitForSubmission"];
  readonly readDraft: () => DraftInput;
  /** `startFocus` is what had focus when the recording started. */
  readonly commitDraft: (
    text: string,
    selection: { readonly start: number; readonly end: number },
    startFocus: Element | null,
  ) => void;
  /** Names the draft in the indicator shown while a recording's editor is off screen. */
  readonly label?: string | null | undefined;
  /** False while the editor stays mounted out of sight, so the indicator still shows. */
  readonly presented?: boolean | undefined;
  /**
   * A draft that is stored outside its editor keeps recording when the editor shows another
   * owner or unmounts; the transcript lands in the stored draft instead.
   */
  readonly persistentDraft?: VoiceInputPersistentDraft | undefined;
};

/**
 * Dictation audio leaves this device only for the environment the person chose, and the
 * recording is abandoned the moment that choice changes or its connection drops. Apple Speech
 * ("device") and `localDefaultEnvironmentId`, the environment on this same machine, keep audio
 * on the device; the latter becomes a grant only on a mic press.
 */
export function useVoiceTranscriptionDestination() {
  const gt = useGT();
  const hydrated = useClientSettingsHydrated();
  const choice = useAudioChoice();
  const grant = choice === "off" ? null : choice;
  const appleSpeechAvailable = useAppleSpeechLocales().length > 0;
  const device = hydrated && grant?.destination.kind === "device";
  const environmentId =
    hydrated && grant && grant.destination.kind !== "device"
      ? grant.destination.environmentId
      : null;
  const environment = useEnvironment(environmentId);
  const clientHost = useIsClientHostEnvironment(environmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryIsClientHost = useIsClientHostEnvironment(primaryEnvironmentId);
  const primaryTranscribes =
    useEnvironment(primaryEnvironmentId)?.serverConfig?.environment.capabilities
      .voiceTranscription === true;
  const primaryConnection = Option.getOrNull(usePreparedConnection(primaryEnvironmentId));
  const primaryCanDictate = useEnvironmentScope(
    primaryEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const canDictate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const cloud = grant?.destination.kind === "cloud" ? grant.destination : undefined;
  const provider = cloud?.provider;
  const model = cloud?.provider === "openrouter" ? cloud.model : undefined;
  const supported =
    environment?.serverConfig?.environment.capabilities[
      provider ? "cloudVoiceTranscription" : "voiceTranscription"
    ] === true;
  return {
    ...(hydrated && choice === null ? { offerFirstRunSetup: true } : {}),
    ...(hydrated &&
    choice === null &&
    primaryIsClientHost &&
    primaryTranscribes &&
    primaryCanDictate &&
    primaryConnection !== null
      ? { localDefaultEnvironmentId: primaryEnvironmentId }
      : {}),
    // The chosen environment runs on this machine.
    ...(clientHost ? { clientHost: true } : {}),
    environmentId,
    ...(device ? { device: true, onDevice: appleSpeechAvailable } : {}),
    ...(provider ? { cloudProvider: provider } : {}),
    ...(model ? { cloudModel: model } : {}),
    grantId: grant?.id ?? null,
    label: device
      ? APPLE_SPEECH_LABEL
      : provider && environment
        ? gt`${{ provider: CLOUD_SPEECH_LABELS[provider] }} via ${{ environment: environment.label }}`
        : (environment?.label ?? null),
    prepared: supported && canDictate ? connection : null,
  };
}

const selectPreview = (activity: VoiceInputSessionActivity) => activity.preview;
const selectLevel = (activity: VoiceInputSessionActivity) => activity.level;

export function useEnvironmentSpeechInput(input: HookInput) {
  const m = useStableCallback(useMessages());
  const navigate = useNavigate();
  const [rawAudioChoice, setRawAudioChoice] = useRawAudioChoice();
  const destination = useVoiceTranscriptionDestination();
  const prepared = destination.prepared;
  const onDevice = destination.onDevice === true;
  const grantId = destination.grantId;
  const cloudProvider = destination.cloudProvider;
  const cloudModel = destination.cloudModel;
  const draftCapabilities = useEnvironment(input.environmentId)?.serverConfig?.environment
    .capabilities;
  const originatingConnection = Option.getOrNull(usePreparedConnection(input.environmentId));
  const canCleanUp = useEnvironmentScope(input.environmentId, AuthOrchestrationOperateScope);
  const cleanupPrepared =
    canCleanUp &&
    (draftCapabilities?.voiceTranscription || draftCapabilities?.cloudVoiceTranscription)
      ? originatingConnection
      : null;
  const clientSettings = useClientSettings();
  const projectId = input.projectId ?? null;
  const projectWords = useEnvironmentSettings(
    input.environmentId,
    (settings) => resolveProjectSettings(settings, projectId).settings.speechProjectCustomWords,
  );
  const [hostId] = useState(() => Symbol("speech-setup-host"));
  const [status, setStatus] = useState<{
    readonly prepared: PreparedConnection;
    readonly seq: number;
    readonly value: EnvironmentSpeechStatus | null;
  } | null>(null);
  const setupStore = getSetupStore(prepared, grantId);
  const setup = useSyncExternalStore(
    (listener) => subscribeSetupStore(setupStore, listener),
    () => setupStore?.state ?? INITIAL_SETUP,
    () => INITIAL_SETUP,
  );
  const storeLatestStatus = useSyncExternalStore(
    (listener) => subscribeSetupStore(setupStore, listener),
    () => setupStore?.latestStatus ?? null,
    () => null,
  );

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- registers this mounted editor as a candidate host for destination setup dialogs
  useEffect(() => {
    if (!setupStore) return;
    return registerSetupHost(setupStore, {
      id: hostId,
      ownerKey: input.ownerKey,
      inlineSetup: input.inlineSetup === true,
      presented: input.presented !== false,
    });
  }, [setupStore, hostId, input.ownerKey, input.inlineSetup, input.presented]);

  const { session, destinationSession } = useRetainedVoiceInputSession({
    prepared,
    grantId,
    onDevice,
    cloudProvider,
    cloudModel,
  });
  const snapshot = useVoiceInputSessionSnapshot(session);
  const owns = snapshot.target?.ownerKey === input.ownerKey;
  const preview = useVoiceInputSessionActivity(
    input.readsActivity === false ? null : session,
    input.ownerKey,
    selectPreview,
  );
  const level = useVoiceInputSessionActivity(
    input.readsLevel ? session : null,
    input.ownerKey,
    selectLevel,
  );
  const state = owns ? snapshot.state : IDLE_VOICE_STATE;
  const retryingDictation =
    state.phase === "error" &&
    state.errorCode === "transcription-failed" &&
    !snapshot.target?.attachRecording;
  const rawAudio = voiceInputBlocksSubmission(state)
    ? Boolean(snapshot.target?.attachRecording)
    : !retryingDictation && rawAudioChoice === true && input.acceptsAudio === true;
  // One microphone: another draft's recording leaves this editor without voice input until it ends.
  const busyElsewhere = !owns && voiceInputBlocksSubmission(snapshot.state);

  const startRequestRef = useRef(0);
  const grantedPressRef = useRef<{ readonly owner: string; readonly settle: () => void } | null>(
    null,
  );
  // Ends a granted press that will not start, so whoever awaits `start()` stops waiting.
  const dropGrantedPress = (owner?: string) => {
    const press = grantedPressRef.current;
    if (!press || (owner !== undefined && press.owner !== owner)) return;
    grantedPressRef.current = null;
    press.settle();
  };
  const latest = {
    input,
    clientSettings,
    cleanupPrepared,
    prepared,
    projectWords,
    session,
    destinationSession,
    rawAudio,
  };
  const latestRef = useRef(latest);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- publishes committed props before an async completion can read them through the session
  useLayoutEffect(() => {
    // Let a download or an already open setup dialog finish loading in the background.
    if (rawAudio && !latestRef.current.rawAudio && !setup.downloading && !setup.open)
      startRequestRef.current += 1;
    latestRef.current = latest;
  });
  const mountedRef = useRef(false);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- resolves any pending first-consent press only when the editor unmounts, not when its initial session attaches
  useEffect(() => () => dropGrantedPress(), []);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- invalidate setup requests when their transcription destination changes or the editor unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startRequestRef.current += 1;
    };
  }, [destinationSession]);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- release a recording that cannot outlive its editor, even when it belongs to a previous destination
  useEffect(() => () => session?.ownerChanged(latestRef.current.input.ownerKey), [session]);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- tells the global indicator this draft is on screen
  useEffect(
    () => (input.presented === false ? undefined : presentVoiceOwner(input.ownerKey)),
    [input.ownerKey, input.presented],
  );

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- probes the chosen environment's speech status once its connection is available
  useEffect(() => {
    if (rawAudio || !prepared || cloudProvider) return;
    let disposed = false;
    const probe = probeSpeechStatus(prepared);
    void probe.promise
      .then((value) => {
        if (!disposed) {
          setStatus((current) =>
            current?.prepared === prepared && current.seq > probe.seq
              ? current
              : { prepared, seq: probe.seq, value },
          );
        }
      })
      .catch(() => {
        if (!disposed) {
          setStatus((current) =>
            current?.prepared === prepared && current.seq > probe.seq
              ? current
              : { prepared, seq: probe.seq, value: null },
          );
        }
      });
    return () => {
      disposed = true;
    };
  }, [prepared, cloudProvider, rawAudio]);
  const localStatus = status?.prepared === prepared ? status : null;
  const currentStatus = !cloudProvider
    ? storeLatestStatus !== null &&
      (localStatus === null || storeLatestStatus.seq > localStatus.seq)
      ? storeLatestStatus.value
      : (localStatus?.value ?? null)
    : null;
  const setupModelId = setup.model?.id;

  const previousOwnerRef = useRef(input.ownerKey);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- abandons a recording that cannot outlive its editor when the draft's owner changes
  useEffect(() => {
    const previous = previousOwnerRef.current;
    if (previous === input.ownerKey && !input.disabled) return;
    previousOwnerRef.current = input.ownerKey;
    startRequestRef.current += 1;
    if (setupStore) resetIdleSetupStore(setupStore, previous);
    if (previous !== input.ownerKey) session?.ownerChanged(previous);
    else if (session?.ownerKey === input.ownerKey) session.cancel();
  }, [input.ownerKey, input.disabled, session, setupStore]);

  const submitAfterDictation = useStableCallback((submit: (text: string) => void) => {
    if (latestRef.current.input.disabled || state.phase === "preparing") return;
    if (!session || !voiceInputBlocksSubmission(state)) {
      submit(latestRef.current.input.readDraft().text);
      return;
    }
    session.queueSubmission(latestRef.current.input.ownerKey, submit);
  });

  const createTarget = useStableCallback((): VoiceInputTarget => {
    const owner = latestRef.current.input.ownerKey;
    const startFocus = document.activeElement;
    const readContext = () => {
      const current = latestRef.current;
      return {
        environmentId: current.input.environmentId,
        projectName: current.input.projectName ?? null,
        projectWords: current.projectWords,
        clientSettings: current.clientSettings,
        cleanup: current.input.cleanup !== false,
        cleanupPrepared: current.cleanupPrepared,
        partialText: current.input.readsActivity !== false,
      };
    };
    // Once this editor shows another draft, its environment and cleanup must not see this one.
    const startContext = readContext();
    const persistent = latestRef.current.input.persistentDraft ?? null;
    // While this editor shows the owner, the live editor is the draft; otherwise the stored one.
    const live = () =>
      mountedRef.current &&
      latestRef.current.input.ownerKey === owner &&
      persistent?.retired?.() !== true;
    return {
      ownerKey: owner,
      attachRecording: rawAudio
        ? async (uri, { signal }) => {
            const response = await fetch(uri, { signal });
            const samples = new Float32Array(await response.arrayBuffer());
            signal.throwIfAborted();
            const current = latestRef.current.input;
            if (!live() || current.disabled || !current.attachAudio) {
              throw new VoiceTranscriptionError({
                code: "unavailable",
                ...translatableMessage(msg("This draft is no longer available.")),
              });
            }
            await current.attachAudio(encodeSpeechWav(samples));
          }
        : null,
      label: latestRef.current.input.label ?? null,
      persistent: persistent !== null,
      open: persistent?.open ?? null,
      waitForSubmission: latestRef.current.input.waitForSubmission,
      waitForDraft: (signal) =>
        live() ? latestRef.current.input.waitForDraft?.(signal) : undefined,
      readDraft: () => {
        if (live()) return latestRef.current.input.readDraft();
        const text = persistent?.readStoredText();
        return text == null ? null : { text, selection: { start: text.length, end: text.length } };
      },
      commitDraft: (text, selection) => {
        if (!live()) {
          persistent?.commitStoredText(text);
          return;
        }
        // Back on a draft that was disabled while it recorded off screen, keep the words.
        if (latestRef.current.input.disabled) {
          persistent?.commitStoredText(text);
          return;
        }
        latestRef.current.input.commitDraft(text, selection, startFocus);
      },
      readContext: () => (live() ? readContext() : startContext),
    };
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- a remounted editor takes over its draft's running recording so a queued Send still sees the transcript
  useEffect(() => {
    if (session?.ownerKey === input.ownerKey && voiceInputBlocksSubmission(session.state))
      session.adopt(createTarget());
  }, [session, input.ownerKey, createTarget]);
  // `modelId` is passed when setup has only just chosen the model and state has not caught up.
  const downloadSetupModel = useStableCallback(
    async (
      chosenModelId?: string,
      bound?: {
        readonly prepared: PreparedConnection;
        readonly store: SpeechSetupStore;
        readonly grantActive: () => boolean;
      },
    ) => {
      const targetPrepared = bound?.prepared ?? prepared;
      const store = bound?.store ?? setupStore;
      const grantActive = bound?.grantActive ?? (grantId ? bindAudioGrant(grantId) : null);
      const modelId = chosenModelId ?? store?.state.model?.id;
      if (!targetPrepared || !store || !grantActive || !modelId || store.state.downloading) return;
      const request = nextSetupRequest(store);
      const stillActive = () => isCurrentSetupRequest(store, request) && grantActive();
      setSetupPollingTarget(store, targetPrepared, grantActive);
      updateSetupStore(store, (current) => ({ ...current, downloading: true, error: null }));
      try {
        const downloaded = await runEnvironmentSpeech(
          downloadEnvironmentSpeechModel(targetPrepared, modelId),
        );
        if (!stillActive()) return;
        const outcome = getSpeechModelDownloadOutcome(downloaded, modelId);
        if (outcome === "needs-selection") {
          try {
            await runEnvironmentSpeech(selectEnvironmentSpeechModel(targetPrepared, modelId));
          } catch {
            if (!stillActive()) return;
            updateSetupStore(store, (current) => ({
              ...current,
              open: true,
              inline: false,
              downloading: false,
              dialogHostId: pickDialogHostId(store, current.dialogHostId ?? hostId),
              error: m(
                msg("The model downloaded, but this environment could not select it. Try again."),
              ),
            }));
            return;
          }
        }
        if (!stillActive()) return;
        const statusProbe = probeSpeechStatus(targetPrepared, true);
        const next = await statusProbe.promise;
        if (!stillActive()) return;
        publishSetupStatus(store, next, statusProbe.seq);
        if (mountedRef.current && latestRef.current.prepared === targetPrepared)
          setStatus((current) =>
            current?.prepared === targetPrepared && current.seq > statusProbe.seq
              ? current
              : { prepared: targetPrepared, seq: statusProbe.seq, value: next },
          );
        const ready =
          outcome !== "incomplete" &&
          next.supported &&
          next.modelId === modelId &&
          next.state !== "missing-model";
        if (ready && store.state.inline) {
          updateSetupStore(store, INITIAL_SETUP);
          toastManager.add({
            type: "success",
            title: m(msg("Voice input is ready")),
            description: m(msg("Press the microphone to start dictating.")),
          });
          return;
        }
        // A failed inline download opens the dialog, which explains it and offers the retry.
        updateSetupStore(store, (current) => ({
          ...current,
          open: true,
          inline: false,
          downloading: false,
          dialogHostId: pickDialogHostId(store, current.dialogHostId ?? hostId),
          step: ready ? 1 : current.step,
          error: ready ? null : m(msg("The model is not ready. Try downloading it again.")),
        }));
      } catch {
        if (!stillActive()) return;
        updateSetupStore(store, (current) => ({
          ...current,
          open: true,
          inline: false,
          downloading: false,
          dialogHostId: pickDialogHostId(store, current.dialogHostId ?? hostId),
          error: m(
            msg("Could not download the model. Check this environment's connection and try again."),
          ),
        }));
      }
    },
  );

  const cancelSetupDownload = useStableCallback(async () => {
    if (!prepared || !setupStore || !setupModelId) return;
    const store = setupStore;
    const cancelRequest = nextSetupRequest(store);
    setSetupPollingTarget(store, null, null);
    updateSetupStore(store, (current) => ({
      ...current,
      open: false,
      inline: false,
      downloading: false,
      dialogHostId: null,
    }));
    try {
      await runEnvironmentSpeech(cancelEnvironmentSpeechModelDownload(prepared, setupModelId));
    } catch (error) {
      if (!isCurrentSetupRequest(store, cancelRequest)) return;
      updateSetupStore(store, (current) => ({
        ...current,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  });

  const loadSetupCatalog = useStableCallback(
    async (
      connection: PreparedConnection,
      selectedModelId: string,
      benchmarkTier: SpeechBenchmarkTier,
    ) => {
      if (!setupStore || !grantId) return;
      const store = setupStore;
      if (store.state.downloading || store.state.inline) return;
      const grantActive = bindAudioGrant(grantId);
      const owner = latestRef.current.input.ownerKey;
      // On this machine the recommended model downloads straight away, beside the mic.
      const inline =
        destination.clientHost === true && latestRef.current.input.inlineSetup === true;
      const request = nextSetupRequest(store);
      const stillActive = () => isCurrentSetupRequest(store, request) && grantActive();
      updateSetupStore(store, {
        ...INITIAL_SETUP,
        open: !inline,
        inline,
        dialogHostId: inline ? null : hostId,
        ownerKey: inline ? null : owner,
      });
      const catalog = await runEnvironmentSpeech(
        getEnvironmentSpeechModels(connection, true),
      ).catch(() => null);
      if (!stillActive()) return;
      const choice = chooseSetupSpeechModel(catalog?.models ?? [], {
        selectedModelId,
        intent: latestRef.current.clientSettings.speechLanguage,
        preferred: preferredSpeechLanguages(),
        benchmarkTier,
      });
      const hasChoice = choice != null;
      updateSetupStore(store, (current) => ({
        ...current,
        // Without a model to download there is a choice to make, which needs the dialog.
        open: current.open || !hasChoice,
        inline: current.inline && hasChoice,
        dialogHostId: !hasChoice
          ? pickDialogHostId(store, current.dialogHostId ?? hostId)
          : current.dialogHostId,
        model: choice ? { ...choice.model, recommended: choice.recommended } : null,
        language: choice?.language ?? null,
        catalogFailed: catalog === null,
        error: choice
          ? null
          : catalog
            ? m(
                msg(
                  "No model matches your language. Choose a model or change the language in Voice settings.",
                ),
              )
            : m(msg("Could not load transcription models. Check the connection and try again.")),
      }));
      if (inline && choice) {
        await downloadSetupModel(choice.model.id, {
          prepared: connection,
          store,
          grantActive,
        });
      }
    },
  );

  const start = useStableCallback(async () => {
    if (latestRef.current.input.disabled || (session && voiceInputBlocksSubmission(session.state)))
      return;
    if (session !== destinationSession && session?.state.phase === "error") session.cancel();
    if (rawAudio) {
      if (destinationSession) await destinationSession.start(createTarget());
      return;
    }
    if (setupStore && (setupStore.state.downloading || setupStore.state.inline)) {
      // An inline download already reports beside the mic.
      if (!setupStore.state.inline)
        updateSetupStore(setupStore, (current) => ({
          ...current,
          open: true,
          dialogHostId: hostId,
          ownerKey: latestRef.current.input.ownerKey,
        }));
      return;
    }
    if (!grantId) {
      if (destination.localDefaultEnvironmentId) {
        // This press is the consent: the audio stays on this machine. Recording starts once the
        // grant's session exists, and the returned promise waits for it so a held shortcut's
        // release still lands after preparation.
        const environmentId = destination.localDefaultEnvironmentId;
        dropGrantedPress();
        await new Promise<void>((settle) => {
          const press = { owner: latestRef.current.input.ownerKey, settle };
          grantedPressRef.current = press;
          window.setTimeout(() => {
            if (grantedPressRef.current === press) dropGrantedPress();
          }, GRANT_RESUME_WINDOW_MS);
          chooseAudioDestination({ kind: "environment", environmentId });
        });
        return;
      }
      if (destination.offerFirstRunSetup && latestRef.current.input.offerSetup !== false)
        await navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
      return;
    }
    if (!destinationSession) return;
    if (rawAudioChoice === null && input.acceptsAudio) {
      setRawAudioChoice(false);
      toastManager.add({
        type: "info",
        title: m(msg("This model accepts audio. You can turn on raw audio in Voice settings.")),
        timeout: 8000,
        actionProps: {
          children: m(msg("Voice settings")),
          onClick: () => void navigate({ to: "/settings/voice", hash: "voice-raw-audio" }),
        },
      });
    }
    const request = ++startRequestRef.current;
    const owner = latestRef.current.input.ownerKey;
    if (onDevice || cloudProvider) {
      await destinationSession.start(createTarget());
      return;
    }
    if (!prepared) return;
    if (setupStore) {
      // Invalidate any abandoned non-downloading catalog/setup state for this editor before starting.
      resetIdleSetupStore(setupStore, owner);
      if (
        !setupStore.state.downloading &&
        !setupStore.state.inline &&
        setupStore.state.ownerKey === null
      ) {
        nextSetupRequest(setupStore);
        updateSetupStore(setupStore, INITIAL_SETUP);
      }
    }
    const stillCurrent = () =>
      request === startRequestRef.current &&
      latestRef.current.destinationSession === destinationSession &&
      latestRef.current.prepared === prepared &&
      latestRef.current.input.ownerKey === owner &&
      !latestRef.current.input.disabled;
    const handleStatus = async (latestStatus: EnvironmentSpeechStatus, seq: number) => {
      if (!stillCurrent()) return;
      if (setupStore && !publishSetupStatus(setupStore, latestStatus, seq)) return;
      setStatus((current) =>
        current?.prepared === prepared && current.seq > seq
          ? current
          : { prepared, seq, value: latestStatus },
      );
      if (!latestStatus.supported) {
        destinationSession.cancel();
        toastManager.add({
          type: "error",
          title: m(msg("Voice input is not available")),
          description: latestStatus.reason,
        });
      } else if (latestStatus.state === "missing-model") {
        destinationSession.cancel();
        await loadSetupCatalog(prepared, latestStatus.modelId, latestStatus.benchmarkTier);
      }
    };

    if (currentStatus?.supported && currentStatus.state === "missing-model") {
      // Setup must remain usable without opening the microphone.
      const target = destinationSession.getSnapshot().target;
      const probeCurrent = () =>
        stillCurrent() && destinationSession.getSnapshot().target === target;
      const statusProbe = probeSpeechStatus(prepared, true);
      const latestStatus = await statusProbe.promise.catch((error: unknown) => {
        if (probeCurrent()) {
          toastManager.add({
            type: "error",
            title: m(msg("Could not start voice input")),
            description: error instanceof Error ? error.message : String(error),
          });
        }
        return null;
      });
      if (!probeCurrent() || !latestStatus) return;
      await handleStatus(latestStatus, statusProbe.seq);
      if (!latestStatus.supported || latestStatus.state === "missing-model" || !probeCurrent())
        return;
    }

    const sessionStartSeq = nextStatusSequence();
    await destinationSession.start(
      createTarget(),
      (latestStatus) => void handleStatus(latestStatus, sessionStartSeq),
    );
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- continues the mic press that granted this machine as the destination once that grant's session and connection exist
  useEffect(() => {
    const press = grantedPressRef.current;
    if (!press) return;
    const canResume = press.owner === input.ownerKey && !input.disabled && !rawAudio;
    // The status probe decides between recording and the model download, so the press waits for it.
    if (
      canResume &&
      (!grantId || !destinationSession || !prepared || status?.prepared !== prepared)
    )
      return;
    grantedPressRef.current = null;
    if (canResume) void start().finally(press.settle);
    else press.settle();
  }, [
    grantId,
    destinationSession,
    prepared,
    status,
    input.ownerKey,
    input.disabled,
    rawAudio,
    start,
  ]);

  const destinationReady =
    grantId === null
      ? Boolean(destination.localDefaultEnvironmentId) ||
        (Boolean(destination.offerFirstRunSetup) && input.offerSetup !== false)
      : onDevice ||
        (prepared !== null &&
          (cloudProvider !== undefined ||
            ((localStatus !== null || storeLatestStatus !== null) &&
              currentStatus?.supported !== false)));
  const {
    inline: inlineSetup,
    dialogHostId,
    ownerKey: _setupOwnerKey,
    open: rawSetupOpen,
    ...setupState
  } = setup;
  const setupOpen = rawSetupOpen && dialogHostId === hostId;
  return {
    available:
      (rawAudio || destinationReady) &&
      !busyElsewhere &&
      typeof navigator !== "undefined" &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioWorkletNode !== "undefined",
    status: currentStatus,
    transcriptionEnvironmentId: destination.environmentId,
    transcriptionEnvironmentLabel: destination.label,
    setup: {
      ...setupState,
      open: setupOpen && !rawAudio,
      setOpen: (open: boolean) => {
        if (!setupStore) return;
        updateSetupStore(setupStore, (current) => ({
          ...current,
          open,
          dialogHostId: open ? hostId : null,
        }));
      },
      retryCatalog:
        setupOpen && setup.catalogFailed && prepared && currentStatus?.supported
          ? () => loadSetupCatalog(prepared, currentStatus.modelId, currentStatus.benchmarkTier)
          : null,
      download: () => downloadSetupModel(),
      cancelDownload: cancelSetupDownload,
      startRecording: async () => {
        if (setupStore)
          updateSetupStore(setupStore, (current) => ({
            ...current,
            open: false,
            dialogHostId: null,
          }));
        await start();
      },
    },
    // Progress of a model download that runs beside the mic rather than in the dialog.
    ...(inlineSetup && setup.downloading
      ? {
          download: {
            downloaded: setup.model?.downloaded ?? 0,
            total: setup.model?.size ?? 0,
          },
        }
      : {}),
    state,
    preview: state.phase === "recording" || state.phase === "transcribing" ? preview : null,
    level,
    recordingStartedAt: owns ? snapshot.recordingStartedAt : null,
    draftHadText: owns && snapshot.draftHadText,
    preparing: state.phase === "preparing",
    busyElsewhere,
    blocksSubmission: voiceInputBlocksSubmission(state),
    freezesEditor:
      voiceInputBlocksSubmission(state) && (!input.allowDraftEdits || snapshot.sendPending),
    start,
    rawAudio,
    prewarm: useStableCallback(() => {
      if (rawAudio || !grantId || !prepared || cloudProvider || onDevice || state.phase !== "idle")
        return;
      // A cached missing-model status can predate a model selection; the environment decides.
      if (currentStatus?.supported === false) return;
      prewarmEnvironmentSpeech(prepared, runEnvironmentSpeech, bindAudioGrant(grantId));
    }),
    submitAfterDictation,
    stop: useStableCallback(() => (owns && session ? session.stop() : Promise.resolve())),
    /** Controls this draft's recording later, even once the editor shows another draft. */
    bindRecording: useStableCallback(() => {
      const owner = latestRef.current.input.ownerKey;
      // Read late: a first press that grants this machine gets its session a moment after binding.
      const bound = () => {
        dropGrantedPress(owner);
        const current = latestRef.current.session;
        const target = current?.getSnapshot().target;
        return target?.ownerKey === owner && Boolean(target.attachRecording) === rawAudio
          ? current
          : null;
      };
      return {
        stop: () => bound()?.stop() ?? Promise.resolve(),
        cancel: () => {
          if (latestRef.current.input.ownerKey === owner) startRequestRef.current += 1;
          bound()?.cancel();
        },
      };
    }),
    cancel: useStableCallback(() => {
      dropGrantedPress();
      if (!rawAudio) {
        startRequestRef.current += 1;
        if (setupStore) resetIdleSetupStore(setupStore, latestRef.current.input.ownerKey);
      }
      if (owns) session?.cancel();
    }),
    skipPostProcessing: useStableCallback(() => {
      if (owns) session?.skipPostProcessing();
    }),
  };
}
