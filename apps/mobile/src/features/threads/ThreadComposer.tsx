import { threadTitleText } from "@onicode/client-runtime/operations";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { alertIfSideChatStarting } from "../../state/side-chat-starts";
import type { ComposerTextPaste } from "../../native/OniComposerEditor.types";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import { settlePromise, squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import { isSkillReloadCommand } from "@onicode/client-runtime/providerSkills";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomValue } from "@effect/atom-react";
import { clampFileAttachmentUploadBytes } from "@onicode/client-runtime/state/attachments";
import { pastedTextDisposition, replaceTextSelection } from "@onicode/client-runtime/text-paste";
import {
  AuthOrchestrationOperateScope,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type EnvironmentId,
  type MessageId,
  type ModelSelection,
  type RuntimeRequestId,
  type ServerConfig as OniServerConfig,
  type UsageLimitsReport,
} from "@onicode/contracts";
import {
  collectProviderUsageLimits,
  hasProviderUsageLimits,
  isUsageLimitsCommand,
} from "@onicode/shared/usageLimits";
import { findPoolForInstance, resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import {
  composerProviderSessionViews,
  providerSessionViewForPrompt,
  type ProviderSessionView,
} from "@onicode/client-runtime/provider-session-views";
import { voiceMessageDuration } from "@onicode/shared/speech";
import { StackActions, useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { use, useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import { AccessibilityInfo, Keyboard, Platform, View } from "react-native";
import { composerImageGallery } from "../../lib/composerImageGallery";
import { filePreviewGallery } from "../../lib/filePreviewGallery";
import {
  FilePreviewModal,
  type FilePreviewItem,
  type FilePreviewSource,
} from "../../components/ui/FilePreviewModal";
import {
  composerAttachmentUploadBlockReason,
  composerAttachmentsStillUploading,
  composerAttachmentUploadsAtom,
} from "../../state/composer-attachment-uploads";
import Animated, {
  type AnimatedRef,
  FadeIn,
  FadeOut,
  ReduceMotion,
  type SharedValue,
  useAnimatedReaction,
} from "react-native-reanimated";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { themeColorWithAlpha } from "../../lib/mobileTheme";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  captureComposerDraftInsertion,
  getComposerDraftSnapshot,
  rememberComposerDraftSelection,
  setComposerDraftText,
  type ComposerDraftSendSettings,
  type ComposerSendPress,
  composerContextImportsAtom,
  countComposerDraftAttachmentsAfterSelection,
  useComposerDraft,
  useComposerDraftResetGeneration,
  waitForComposerContextImport,
  watchComposerDraftEdits,
} from "../../state/use-composer-drafts";
import {
  getQueuedRunEdit,
  keptQueuedEditAttachments,
  type QueuedRunEdit,
} from "../../state/queued-run-edit";
import type { ComposerDocumentAttachment } from "../../lib/composerContext";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  nativeImagePasteKey,
  nativeImagePastePending,
  nativeTextPasteCount,
} from "../../state/composerDraftOperations";
import {
  recallComposerPrompt,
  useComposerPromptRecallActive,
} from "../../state/composer-prompt-recall";
import { useProject, useProjects, useVisibleThreadShells } from "../../state/entities";
import { useCanManageInstructions } from "../../state/instructions";
import { openSettings as openSettingsPage } from "../settings/settings-navigation";
import { useMentionableEnvironments } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { reportDraftActivity } from "../../state/providerSession";
import { useEnvironmentScopeDenied } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { scopeProjectRef, scopeThreadRef } from "@onicode/client-runtime/environment";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ComposerAttachmentButton } from "./ComposerAttachmentButton";
import {
  ComposerAttachmentStrip,
  ComposerAttachmentThumbnail,
  ComposerPendingImageTile,
} from "../../components/ComposerAttachmentStrip";
import { VideoPreviewModal, type VideoPreviewSource } from "../../components/ui/VideoPreviewModal";
import { ComposerEditor, type ComposerEditorHandle } from "../../components/ComposerEditor";
import {
  COMPOSER_BOTTOM_GUTTER,
  COMPOSER_TRANSITION_DURATION_MS,
  ComposerSurface,
  INLINE_EDITOR_MIN_WIDTH,
  useComposerChrome,
  useCompactComposerEditor,
} from "../../components/ComposerSurface";
import { fileRoutePathSegments } from "../files/filePath";
import { ComposerActionButton, ComposerInlineControl } from "../../components/ComposerToolbar";
import { formatTokens } from "@onicode/shared/usageFormat";
import { ComposerModelControl } from "../../components/ComposerModelControl";
import {
  composerStripAttachments,
  discardPastedImages,
  type DraftComposerFileAttachment,
  type FileBackedComposerAttachment,
  type ComposerMediaSource,
} from "../../lib/composerImages";
import { drawableDraftImage, withDrawableDraftImages } from "../../lib/drawableDraftImages";
import { DraftImageAnnotationEditor } from "./ImageAnnotationEditor";
import { composerAttachmentUploadKey } from "../../lib/composerAttachmentUploadQueue";
import {
  buildModelOptions,
  findSelectedModel,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useComposerTextRole } from "../settings/appearance/useScaledTextRole";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { Menu } from "../../components/ui/Menu";
import {
  composerClearCommand,
  composerRunsDraftLocally,
  type ActiveTurnComposerAction,
} from "@onicode/client-runtime/state/composer-dispatch";
import type { FollowUpBehavior } from "../../lib/followUpBehavior";
import {
  resolveComposerSendPresentation,
  resolveComposerSubmit,
  type ComposerSendPresentation,
} from "./composerSendPresentation";
import {
  useNativeImagesConverting,
  useNativeImagesConvertingCount,
  useNativeTextPastesPending,
  useSubmitAfterNativeImages,
} from "./useSubmitAfterNativeImages";
import { ComposerHeldSendBanner } from "./ComposerHeldSend";
import { ComposerCommandPopover } from "./ComposerCommandPopover";
import { ComposerPopoverAnchor } from "./ComposerPopoverAnchor";
import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";
import { useComposerCommandMenu } from "./use-composer-command-menu";
import type { ComposerEnvironmentCandidate } from "@onicode/client-runtime/composerThreadItems";
import { offersLinkedEnvironments } from "@onicode/client-runtime/link-request";
import {
  ComposerDictationButton,
  ComposerDictationCancelAction,
  ComposerDictationError,
  ComposerDictationLevelPill,
} from "../voice-input/ComposerDictationControl";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { rawAudioChoiceAtom } from "../voice-input/VoiceInputProvider";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import { attachVoiceRecording } from "../voice-input/rawAudio";
import { hasEnvironmentVoiceCapture } from "../voice-input/voiceDestination";
import { resolveVoiceComposerPresentation } from "../voice-input/voiceInputPresentation";
import type { ExistingThreadSettingsRouteParams } from "./ThreadSettingsSheet";
import { perfProbe } from "../development/perf-probe-hooks";
import {
  useThreadSettingsSheetPresentation,
  type NavigationWithFinishTransitioning,
} from "./use-thread-settings-sheet-presentation";

export const COMPOSER_COLLAPSED_CHROME = 60;
export const THREAD_COMPOSER_BOTTOM_GUTTER = COMPOSER_BOTTOM_GUTTER;

const NO_MACHINES: ReadonlyArray<ComposerEnvironmentCandidate> = [];

export interface ThreadComposerProps {
  readonly isDraft?: boolean;
  readonly canOperateThread: boolean;
  readonly placeholder: string;
  /** The provider's predicted next prompt; a space typed into the empty composer inserts it. */
  readonly promptSuggestion?: string | null;
  readonly contentMaxWidth?: number;
  readonly draftControls?: ReactNode;
  readonly bottomInset?: number;
  /** The editor row, and its height on the UI thread, which leads the row's layout while it animates. */
  readonly rowRef?: AnimatedRef<Animated.View>;
  readonly rowHeight?: SharedValue<number>;
  readonly connectionState: RemoteClientConnectionState;
  readonly selectedThread: EnvironmentThreadShell;
  readonly reportedModelSelection?: ModelSelection | null;
  readonly hasCompactableConversation: boolean;
  /** Set while the next send compacts the thread first. */
  readonly compactBeforeSend?: {
    readonly tokens: number;
    readonly keepFullHistory: boolean;
    readonly toggleKeepFullHistory: () => void;
  } | null;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  readonly onFreshSession?: () => void;
  readonly offersSideChat?: boolean;
  /** Opens the thread's `/context` or `/mcp` view. */
  readonly onProviderSessionView?: (view: ProviderSessionView) => void;
  readonly serverConfig: OniServerConfig | null;
  readonly queueCount: number;
  readonly activeThreadBusy: boolean;
  /** Sending declines a pending approval and redirects the agent, so `/side` is plain text. */
  readonly redirectsApproval: boolean;
  /** Pending approvals; a send passes on those shown when it was pressed. */
  readonly pendingApprovalIds: ReadonlyArray<RuntimeRequestId>;
  readonly canStopThread: boolean;
  readonly environmentId: EnvironmentId;
  readonly projectCwd: string | null;
  readonly sendBlockedReason?: string | null;
  readonly interactionLocked?: boolean;
  readonly draftKey?: string;
  readonly queuedEdit?: {
    readonly edit: QueuedRunEdit;
    readonly saving: boolean;
    readonly onRemoveExistingAttachment: (attachmentId: string) => void;
  } | null;
  readonly followUpBehavior: FollowUpBehavior;
  readonly canSteerActiveTurn: boolean;
  readonly hidden: boolean;
  readonly editorRef?: RefObject<ComposerEditorHandle | null>;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onPickDraftMedia: (source: ComposerMediaSource) => Promise<void>;
  readonly onPickDraftFiles: () => Promise<void>;
  readonly onNativePasteImages: (uris: ReadonlyArray<string>) => Promise<boolean>;
  readonly onNativePasteText: (paste: ComposerTextPaste) => Promise<boolean>;
  readonly onRemoveDraftImage: (imageId: string) => void;
  readonly onStopThread: () => void;
  /** Present while the thread's queue is held. */
  readonly onResumeQueue: (() => Promise<void>) | null;
  /** Sends the next queued message or waiting steer into the running turn. */
  readonly onSteerNextQueued?: () => void;
  /**
   * `stillSendable` reports whether the draft is unchanged after any wait before sending, and
   * `approvalIdsAtPress` the approvals shown when Send was pressed.
   */
  readonly onSendMessage: (
    followUp?: ActiveTurnComposerAction,
    stillSendable?: () => boolean,
    approvalIdsAtPress?: ReadonlyArray<RuntimeRequestId>,
    press?: ComposerSendPress,
  ) => Promise<MessageId | null>;
  readonly onShowUsageLimits: (report: UsageLimitsReport | null) => void;
  readonly canSwitchProvider: boolean;
  readonly onHeightChange?: (height: number) => void;
  readonly onEditorFocusChange?: (focused: boolean) => void;
}

const COMPOSER_ATTACHMENT_ENTERING =
  Platform.OS === "android"
    ? FadeIn.duration(160)
    : FadeIn.delay(COMPOSER_TRANSITION_DURATION_MS).duration(160).reduceMotion(ReduceMotion.System);

const FOLLOW_UP_ACTION_LABEL = {
  queue: msg({ context: "verb, send after the current turn" })`Queue`,
  steer: msg("Steer now"),
  restart: msg("Restart turn"),
} as const;

const FOLLOW_UP_ACTION_SUBTITLE = {
  queue: msg("Run after the current turn"),
  steer: msg("Interrupt what the agent is doing"),
  restart: msg("Start the turn over with this message"),
} as const;

function SendActionButton(props: {
  readonly size?: "regular" | "large";
  readonly accessibilityLabel: string;
  readonly presentation: ComposerSendPresentation;
  readonly disabled: boolean;
  readonly busy?: boolean;
  readonly onSend: (followUp?: ActiveTurnComposerAction) => void;
}) {
  const { presentation } = props;
  const gt = useGT();
  const m = useMessages();
  const button = (
    <ComposerActionButton
      accessibilityLabel={props.accessibilityLabel}
      size={props.size}
      icon={presentation.icon}
      variant="primary"
      disabled={props.disabled}
      busy={props.busy}
      onPress={() => props.onSend()}
    />
  );
  if (!presentation.offersFollowUpChoice || presentation.action === null || props.disabled) {
    return button;
  }
  const actions = [presentation.action, presentation.alternate].filter(
    (action): action is ActiveTurnComposerAction => action !== null,
  );
  return (
    <Menu
      accessibilityLabel={gt`Choose how to send this message`}
      shouldOpenOnLongPress
      actions={actions.map((action) => ({
        id: action,
        title: m(FOLLOW_UP_ACTION_LABEL[action]),
        subtitle: m(FOLLOW_UP_ACTION_SUBTITLE[action]),
        state: action === presentation.action ? ("on" as const) : ("off" as const),
      }))}
      onPressAction={({ nativeEvent }) =>
        props.onSend(nativeEvent.event as ActiveTurnComposerAction)
      }
    >
      {button}
    </Menu>
  );
}

export const ThreadComposer = function ThreadComposer(props: ThreadComposerProps) {
  // Called as locals: a `props.onX()` call makes the compiler key the element around it on the
  // whole `props` object, which is new on every render.
  const {
    onSendMessage,
    onChangeDraftMessage,
    onPickDraftMedia,
    onPickDraftFiles,
    onShowUsageLimits,
    onProviderSessionView,
    onHeightChange,
    onNativePasteImages,
    onNativePasteText,
  } = props;
  const gt = useGT();
  const messages = useMessages();
  const project = useProject(scopeProjectRef(props.environmentId, props.selectedThread.projectId));
  const projects = useProjects();
  const { themeVariables: materialTheme } = useAppearancePreferences();
  const composerPanel = materialTheme["--color-composer-panel"];
  const navigation = useNavigation();
  const foregroundColor = useUniwindTheme()["--color-foreground"];
  const bodyText = useComposerTextRole();
  const fallbackInputRef = useRef<ComposerEditorHandle>(null);
  const inputRef = props.editorRef ?? fallbackInputRef;
  const { rowRef, rowHeight } = props;
  const acceptedSuggestionRef = useRef<string | null>(null);
  const [isFocused, setIsFocused] = useState(false);
  const settingsRoutePresentedRef = useRef(false);
  const settingsSheetPresentation = useThreadSettingsSheetPresentation({
    editorRef: inputRef,
    onPresent: () => {
      if (settingsRoutePresentedRef.current) return;
      settingsRoutePresentedRef.current = true;
      // The draft composer edits the new-task flow, which owns its own settings route.
      navigation.dispatch(
        props.isDraft
          ? StackActions.push("NewTaskThreadSettings")
          : StackActions.push("ThreadSettingsSheet", {
              environmentId: props.environmentId,
              threadId: props.selectedThread.id,
              draftKey: composerDraftKey,
            } satisfies ExistingThreadSettingsRouteParams),
      );
    },
  });
  const disposeSettingsSheetPresentation = useEffectEvent(settingsSheetPresentation.dispose);
  const wasExpandedBeforePreviewRef = useRef(false);
  const inFlightThreadIdsRef = useRef(new Set<string>());

  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const [previewVideo, setPreviewVideo] = useState<VideoPreviewSource | null>(null);
  const [drawing, setDrawing] = useState<{
    readonly draftKey: string;
    readonly attachment: FileBackedComposerAttachment;
  } | null>(null);
  const composerOwnerKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
  const composerDraftKey = props.draftKey ?? composerOwnerKey;
  const readResetGeneration = useComposerDraftResetGeneration(composerDraftKey);
  const {
    text: draftMessage,
    attachments: draftAttachments,
    context: draftContext,
    accountRouting: draftAccountRouting,
  } = useComposerDraft(composerDraftKey);
  const recallingPrompt = useComposerPromptRecallActive(composerDraftKey, draftMessage);
  const queuedEdit = props.queuedEdit ?? null;
  const ownsActiveDraft = () =>
    props.isDraft || getQueuedRunEdit(composerOwnerKey)?.runId === queuedEdit?.edit.runId;
  const queuedEditHoldsAttachments =
    queuedEdit !== null && keptQueuedEditAttachments(queuedEdit.edit, draftContext).length > 0;
  const imagesConverting = useNativeImagesConverting(composerDraftKey);
  const pendingNativeImageCount = useNativeImagesConvertingCount(composerDraftKey);
  const pendingPastedTextAttachmentCount = useNativeTextPastesPending(composerDraftKey);
  const hasContent =
    draftMessage.trim().length > 0 ||
    draftAttachments.length > 0 ||
    imagesConverting ||
    queuedEditHoldsAttachments;
  const showStopAction = !hasContent && props.canStopThread && queuedEdit === null;
  const onResumeQueue = props.onResumeQueue;
  const onSteerNextQueued = props.onSteerNextQueued;
  const [resumingQueue, setResumingQueue] = useState(false);
  const showResumeAction =
    !hasContent && !showStopAction && queuedEdit === null && onResumeQueue !== null;
  const handleResumeQueue = async () => {
    if (resumingQueue || onResumeQueue === null) return;
    setResumingQueue(true);
    await onResumeQueue();
    setResumingQueue(false);
  };

  const operateDenied = useEnvironmentScopeDenied(
    props.environmentId,
    AuthOrchestrationOperateScope,
  );
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const uploadStates = useAtomValue(composerAttachmentUploadsAtom);
  const attachmentsUploading =
    props.connectionState === "connected" &&
    composerAttachmentsStillUploading({
      environmentId: props.environmentId,
      attachments: draftAttachments,
      serverConfig: props.serverConfig,
      states: uploadStates,
    });
  const currentModelSelection = props.selectedThread.modelSelection;
  const selectedInstanceId = props.selectedThread.modelSelection.instanceId;
  const modelUnavailable =
    props.connectionState === "connected" &&
    isModelSelectionUnavailable(
      serverConfigForCwd(props.serverConfig, props.projectCwd),
      currentModelSelection,
      props.selectedThread.projectId,
    );
  const selectedProviderStatus =
    serverConfigForCwd(props.serverConfig, props.projectCwd)?.providers.find(
      (p) => p.instanceId === selectedInstanceId,
    ) ?? null;
  const modelSupportsAudio =
    findSelectedModel(selectedProviderStatus ?? undefined, currentModelSelection.model)
      ?.supportsAudioInput === true;
  const openDraftDocument = (attachment: ComposerDocumentAttachment) => {
    Keyboard.dismiss();
    navigation.navigate("ThreadAttachment", {
      environmentId: String(props.environmentId),
      threadId: String(props.selectedThread.id),
      attachmentId: attachment.attachmentId,
      name: attachment.name,
      mimeType: attachment.mimeType,
      sizeBytes: String(attachment.sizeBytes),
      draftKey: composerDraftKey,
    });
  };
  // Updating a queued message saves `/usage-limits` as its text.
  const usageLimitsOffered =
    queuedEdit === null &&
    selectedProviderStatus !== null &&
    hasProviderUsageLimits(
      selectedProviderStatus.driver,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
    );
  const sessionViews = composerProviderSessionViews(
    props.isDraft || onProviderSessionView === undefined ? null : selectedProviderStatus,
    { editingQueuedMessage: queuedEdit !== null },
  );
  const freshSessionSupported =
    !props.isDraft && props.selectedThread.latestRun != null && props.serverConfig != null;
  // A send waits for converting images, so they count as attached.
  const holdsOnlyText = draftAttachments.length === 0 && !imagesConverting;
  const draftRunsLocally = composerRunsDraftLocally({
    text: draftMessage,
    holdsOnlyText,
    // A redirect's text answers its approval, so `/side` there is that text.
    sideChat: !props.redirectsApproval,
    usageLimits: usageLimitsOffered,
    codexFeedback: selectedProviderStatus?.driver === "codex",
    freshSession: props.onFreshSession !== undefined && draftContext === undefined,
    sessionViews: onProviderSessionView === undefined ? [] : sessionViews,
  });
  const sendPresentation = resolveComposerSendPresentation(
    {
      editingQueuedMessage: queuedEdit !== null,
      running: props.activeThreadBusy && !draftRunsLocally,
      canSteer: props.canSteerActiveTurn,
      followUpBehavior: props.followUpBehavior,
      deliveryDeferred:
        !draftRunsLocally &&
        (props.connectionState !== "connected" || props.queueCount > 0 || attachmentsUploading),
    },
    messages,
  );
  const sendLabel = sendPresentation.label;
  const openUsageLimits = () => {
    const report = collectProviderUsageLimits(
      currentModelSelection.instanceId,
      props.serverConfig?.providers ?? [],
      props.serverConfig?.usageLimitSources ?? [],
      Date.now(),
      currentModelSelection.model,
    );
    onShowUsageLimits(report);
    if (!report) {
      Dialog.alert(
        gt`Usage limits unavailable`,
        gt`This provider does not currently report limits.`,
      );
    }
    return report !== null;
  };

  const mentionableEnvironments = useMentionableEnvironments();
  const canManageInstructions = useCanManageInstructions(props.environmentId);
  const openInstructions = () =>
    openSettingsPage(navigation, "SettingsInstructions", {
      environmentId: props.environmentId,
      projectId: props.selectedThread.projectId,
    });
  // Mentions name any model for the agent, so they aren't limited to models this thread can switch to.
  const mentionModelOptions = buildModelOptions(
    props.serverConfig,
    currentModelSelection,
    undefined,
    props.selectedThread.projectId,
  );
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const composerMenu = useComposerCommandMenu({
    projects,
    draftMessage: draftMessage,
    ownerKey: composerDraftKey,
    // A recalled prompt can end in a mention or slash trigger; stepping past it should not search.
    enabled: !recallingPrompt,
    environmentId: props.environmentId,
    threadShells: useVisibleThreadShells(draftMessage.includes("@")),
    environments: offersLinkedEnvironments(props.serverConfig)
      ? mentionableEnvironments
      : NO_MACHINES,
    linkedEnvironments: useLinkedEnvironments(props.environmentId),
    currentThreadId: props.selectedThread.id,
    projectCwd: props.projectCwd,
    pullRequestProjectId: props.serverConfig ? (project?.id ?? null) : null,
    pullRequestRepository: project?.repositoryIdentity?.displayName ?? null,
    threadPullRequests: props.selectedThread.pullRequests,
    selectedProviderStatus,
    hasThread: !props.isDraft,
    hasCompactableConversation: props.hasCompactableConversation,
    onChangeDraftMessage,
    offersUsageLimits: usageLimitsOffered,
    // Picking the command leaves the draft's attachments in place, as on desktop.
    onUsageLimits: usageLimitsOffered ? openUsageLimits : undefined,
    onOpenModelPicker: settingsSheetPresentation.open,
    modelOptions: mentionModelOptions,
    modelProviders: props.serverConfig?.providers,
    ...(props.onFreshSession === undefined ? {} : { onFreshSession: props.onFreshSession }),
    freshSessionSupported,
    offersSideChat: props.offersSideChat === true,
    providerSessionViews: sessionViews,
    ...(onProviderSessionView === undefined ? {} : { onProviderSessionView }),
    ...(canManageInstructions ? { onOpenInstructions: openInstructions } : {}),
    ...(serverSettings == null
      ? {}
      : {
          skillSwitches: {
            settings: serverSettings,
            projectId: props.selectedThread.projectId,
            toolOverrides: props.selectedThread.source.toolOverrides,
          },
        }),
  });
  const rawAudioEnabled = useAtomValue(rawAudioChoiceAtom);
  const showingAudioHint = useRef(false);
  const closeInspectorSheet = use(InspectorSheetContext);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const maxAudioBytes =
    props.serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const acceptsAudio =
    hasEnvironmentVoiceCapture && maxAudioBytes !== undefined && modelSupportsAudio;
  const composerLocked = props.interactionLocked === true || queuedEdit?.saving === true;
  const voiceInput = useVoiceInputController({
    disabled: composerLocked,
    ownerKey: composerDraftKey,
    recordingHandler:
      acceptsAudio && rawAudioEnabled
        ? (uri, { signal }) =>
            attachVoiceRecording({
              draftKey: composerDraftKey,
              uri,
              signal,
              maxBytes: maxAudioBytes,
              readExistingCount: () => {
                if (!queuedEdit) return 0;
                const edit = getQueuedRunEdit(composerOwnerKey);
                if (edit?.runId !== queuedEdit.edit.runId) return null;
                return keptQueuedEditAttachments(
                  edit,
                  getComposerDraftSnapshot(composerDraftKey).context,
                ).length;
              },
            })
        : null,
    label: threadTitleText(props.selectedThread.title, messages),
    readDraftMessage: () => getComposerDraftSnapshot(composerDraftKey).text,
    waitForDraft: (signal) => waitForComposerContextImport(composerDraftKey, signal),
    readResetGeneration,
    selection: composerMenu.selection,
    readSelection: () => captureComposerDraftInsertion(composerDraftKey),
    hidden: props.hidden,
    onChangeDraftMessage: (text, selection) => {
      setComposerDraftText(composerDraftKey, text);
      rememberComposerDraftSelection(composerDraftKey, text, selection);
    },
    onChangeSelection: composerMenu.onSelectionChange,
  });
  const startVoiceInput = () => {
    if (showingAudioHint.current) return;
    if (!acceptsAudio || rawAudioEnabled !== undefined) return voiceInput.start();
    showingAudioHint.current = true;
    const dismiss = () => {
      showingAudioHint.current = false;
    };
    void savePreferences({ rawAudioEnabled: false });
    Dialog.alert(
      gt`Raw audio`,
      gt`This model accepts audio. You can turn on raw audio in Voice settings.`,
      [
        { text: gt`Cancel`, style: "cancel", onPress: dismiss },
        {
          text: gt`Voice settings`,
          onPress: () => {
            dismiss();
            const openVoice = () => navigation.navigate("SettingsVoice");
            if (closeInspectorSheet) closeInspectorSheet(openVoice);
            else openVoice();
          },
        },
        {
          text: gt`Start dictation`,
          onPress: () => {
            dismiss();
            voiceInput.start();
          },
        },
      ],
      { onDismiss: dismiss },
    );
  };
  const isEditorLocked = composerLocked || voiceInput.freezesEditor;
  const isSubmissionLocked = composerLocked || voiceInput.blocksSubmission;
  const recallPrompt =
    !props.isDraft &&
    queuedEdit === null &&
    !isSubmissionLocked &&
    draftAttachments.length === 0 &&
    (draftMessage.length === 0 || recallingPrompt)
      ? (direction: "backward" | "forward") =>
          recallComposerPrompt({
            draftKey: composerDraftKey,
            direction,
            // Read on the key press: these rows change with every streamed delta.
            messages: appAtomRegistry
              .get(
                environmentThreadDetails.visibleTurnItemsAtom(
                  scopeThreadRef(props.environmentId, props.selectedThread.id),
                ),
              )
              .flatMap(({ item }) =>
                // A queued prompt has not been sent; it is edited in the queue.
                item.type !== "user_message" ||
                (item.inputIntent === "queued_turn" && item.status === "pending")
                  ? []
                  : [{ ...item, role: "user", id: item.messageId }],
              ),
          })
      : undefined;
  const voicePresentation = resolveVoiceComposerPresentation(
    voiceInput.state,
    messages,
    voiceInput.rawAudio,
  );
  const isRecordingDictation = voiceInput.state.phase === "recording";
  const showDictationLevel =
    isRecordingDictation ||
    voiceInput.state.phase === "transcribing" ||
    voiceInput.state.phase === "post-processing";
  // The spoken message is the content, so Send takes the slot an empty draft gives to Stop or Resume.
  const dictationOwnsSend = isRecordingDictation || voiceInput.sendPending;
  const isExpanded = isFocused || settingsSheetPresentation.keepsComposerExpanded;
  const offeredPromptSuggestion =
    draftMessage.length === 0 ? (props.promptSuggestion ?? null) : null;
  const editorPlaceholder = offeredPromptSuggestion ?? props.placeholder;
  const editorPlaceholderHint = offeredPromptSuggestion === null ? undefined : gt`Space to use`;
  const { usesLargeControls, paddingVertical: surfacePaddingVertical } = useComposerChrome();
  const showsCommandMenu =
    !isEditorLocked &&
    composerMenu.trigger !== null &&
    composerMenu.trigger !== undefined &&
    (composerMenu.items.length > 0 || composerMenu.trigger.kind === "pull-request");
  const dictationError =
    voiceInput.state.phase === "error" &&
    (!showsCommandMenu || voiceInput.state.errorCode !== "no-speech") ? (
      <ComposerDictationError
        floating={!showsCommandMenu}
        error={voiceInput.state.error}
        code={voiceInput.state.errorCode}
        onDismiss={voiceInput.cancel}
      />
    ) : null;
  const [compactRowWidth, setCompactRowWidth] = useState(0);
  const compactAttachmentLimit = compactRowWidth >= 500 ? 3 : 1;
  // Animate only while typing; a thread switch or restored draft lands in place.
  const compactEditor = useCompactComposerEditor(
    bodyText,
    draftMessage.length > 0 || offeredPromptSuggestion !== null,
    Platform.OS === "ios" && isFocused,
  );
  useAnimatedReaction(
    () => compactEditor.rowHeight.get(),
    (height) => rowHeight?.set(height),
    [rowHeight],
  );
  const attachmentBlockReason = composerAttachmentUploadBlockReason(
    {
      environmentId: props.environmentId,
      attachments: draftAttachments,
      connected: props.connectionState === "connected",
      serverConfig: props.serverConfig,
      states: uploadStates,
    },
    messages,
  );
  const contextImports = useAtomValue(composerContextImportsAtom);
  const sendBlockedReason =
    (queuedEdit?.saving === true ? gt`Saving…` : null) ??
    props.sendBlockedReason ??
    (pendingPastedTextAttachmentCount > 0 ? gt`Attaching pasted text` : null) ??
    attachmentBlockReason;
  // Dictation adds the content and lifts its own lock before the queued send runs.
  const canSendAfterDictation =
    (props.canOperateThread || props.connectionState !== "connected") &&
    !contextImports[composerDraftKey] &&
    props.interactionLocked !== true &&
    queuedEdit?.saving !== true &&
    sendBlockedReason === null &&
    !modelUnavailable;
  const canSend = canSendAfterDictation && hasContent && !isSubmissionLocked;
  const canTapSend = isRecordingDictation
    ? canSendAfterDictation && pendingNativeImageCount === 0 && !voiceInput.sendPending
    : canSend;

  // A pending sheet presentation or focus restore has no composer left to act on.
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- disposes the pending settings sheet presentation and focus restore on unmount
  useEffect(() => () => disposeSettingsSheetPresentation(), []);

  const onPressPreview = (source: FilePreviewSource) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewVideo(null);
    setPreviewFile(
      (current) =>
        current ??
        withDrawableDraftImages(
          {
            ...source,
            gallery: filePreviewGallery(source, composerImageGallery(draftAttachments)),
          },
          draftAttachments,
        ),
    );
  };

  const closePreview = () => {
    setPreviewFile(null);
    setPreviewVideo(null);
    if (wasExpandedBeforePreviewRef.current) {
      setTimeout(() => {
        if (navigation.isFocused()) inputRef.current?.focus();
      }, 100);
    }
  };

  const onDrawPreview = (item: FilePreviewItem) => {
    const attachment = drawableDraftImage(draftAttachments, item);
    if (!attachment) return closePreview();
    // The editor covers the composer, so closing the viewer must not raise the keyboard.
    wasExpandedBeforePreviewRef.current = false;
    setPreviewFile(null);
    setDrawing({ draftKey: composerDraftKey, attachment });
  };

  const onPressVideo = (attachment: DraftComposerFileAttachment, sourceIdentifier: string) => {
    wasExpandedBeforePreviewRef.current = isFocused;
    setPreviewFile(null);
    setPreviewVideo((current) => current ?? { type: "local", attachment, sourceIdentifier });
  };

  const onEditorFocusChange = props.onEditorFocusChange;
  const handleFocus = () => {
    setIsFocused(true);
    settingsSheetPresentation.onEditorFocusChange(true);
    onEditorFocusChange?.(true);
  };

  const handleBlur = () => {
    setIsFocused(false);
    settingsSheetPresentation.onEditorFocusChange(false);
    onEditorFocusChange?.(false);
  };
  const handleSend = async (
    followUp: ActiveTurnComposerAction | undefined,
    approvalIdsAtPress: ReadonlyArray<RuntimeRequestId>,
    settingsAtPress: ComposerDraftSendSettings,
    away = false,
  ) => {
    if (isSubmissionLocked || sendBlockedReason !== null) return;
    if (nativeTextPasteCount(nativeImagePasteKey(composerDraftKey)) > 0) return;
    // A send left while away runs on the last render, from before its images joined the draft.
    const { text: draftText, attachments, context } = getComposerDraftSnapshot(composerDraftKey);
    if (usageLimitsOffered && isUsageLimitsCommand(draftText) && attachments.length === 0) {
      if (openUsageLimits()) onChangeDraftMessage("");
      return;
    }
    const sessionView = providerSessionViewForPrompt(draftText, sessionViews);
    if (sessionView !== null && attachments.length === 0 && onProviderSessionView) {
      onChangeDraftMessage("");
      onProviderSessionView(sessionView);
      return;
    }
    const clearCommand = composerClearCommand({
      commandText: draftText,
      holdsOnlyText:
        attachments.length === 0 &&
        context === undefined &&
        (queuedEdit === null || keptQueuedEditAttachments(queuedEdit.edit, context).length === 0),
      freshSessionSupported,
      freshSessionOffered: props.onFreshSession !== undefined,
    });
    if (clearCommand === "refuse") {
      if (queuedEdit !== null) {
        Dialog.alert(
          gt`Queued message not updated`,
          gt`A queued message can't start a fresh session. Remove ${{ command: draftText.trim() }} to save it.`,
        );
      } else {
        Dialog.alert(
          gt`Message not sent`,
          gt`Answer the request first, then send ${{ command: draftText.trim() }} to start a fresh session.`,
        );
      }
      return;
    }
    const threadKey = scopedThreadKey(props.environmentId, props.selectedThread.id);
    if (alertIfSideChatStarting(threadKey)) return;
    if (inFlightThreadIdsRef.current.has(threadKey)) return;
    inFlightThreadIdsRef.current.add(threadKey);
    const flushed = await inputRef.current?.flushPendingInput();
    if (
      flushed === false ||
      !ownsActiveDraft() ||
      appAtomRegistry.get(composerContextImportsAtom)[composerDraftKey]
    ) {
      inFlightThreadIdsRef.current.delete(threadKey);
      return;
    }
    const draftAtSend = getComposerDraftSnapshot(composerDraftKey);
    const stillSendable = () => {
      const draft = getComposerDraftSnapshot(composerDraftKey);
      return (
        !nativeImagePastePending(nativeImagePasteKey(composerDraftKey)) &&
        draft.text === draftAtSend.text &&
        draft.attachments.length === draftAtSend.attachments.length &&
        draft.attachments.every(
          (attachment, index) => attachment.id === draftAtSend.attachments[index]?.id,
        )
      );
    };
    const press: ComposerSendPress = {
      ...settingsAtPress,
      draftKey: composerDraftKey,
      flushInput: async () => (await inputRef.current?.flushPendingInput()) ?? true,
      away,
    };
    const sent = await settlePromise(() =>
      onSendMessage(followUp, stillSendable, approvalIdsAtPress, press),
    );
    inFlightThreadIdsRef.current.delete(threadKey);
    if (AsyncResult.isFailure(sent)) {
      console.error("[composer] send failed", squashAtomCommandFailure(sent));
      return false;
    }
    if (sent.value === null) return false;
    if (isSkillReloadCommand(draftAtSend.text) && props.projectCwd) {
      void refreshProviders({
        environmentId: props.environmentId,
        input: {
          instanceId: currentModelSelection.instanceId,
          cwd: props.projectCwd,
          fresh: true,
        },
      });
    }
    return true;
  };

  const nativeImageSubmit = useSubmitAfterNativeImages({
    draftKey: composerDraftKey,
    readResetGeneration,
    blocked: isSubmissionLocked || !canSendAfterDictation,
    approvalIds: props.pendingApprovalIds,
    onPasteImages: onNativePasteImages,
    discardImages: (uris) => void discardPastedImages(uris),
    // A queued edit's mode and model live on the thread's own draft.
    watchDraft: (onEdit) => watchComposerDraftEdits(composerDraftKey, composerOwnerKey, onEdit),
    flushInput: async () => inputRef.current?.flushPendingInput(),
    onSubmit: (followUp, approvalIdsAtPress, settingsAtPress, away) =>
      handleSend(followUp, approvalIdsAtPress, settingsAtPress, away),
  });
  // Kept out of handleSend: a reference to the hook declared after it stops the compiler caching it.
  const heldSend = nativeImageSubmit.held;
  const sendOrDefer = (followUp?: ActiveTurnComposerAction) => {
    if (isSubmissionLocked || sendBlockedReason !== null || heldSend !== null) return;
    // Sending now would leave a still-converting pasted image out of the turn, so wait for it.
    const settings: ComposerDraftSendSettings = {
      runtimeMode: props.selectedThread.runtimeMode,
      modelSelection: currentModelSelection,
      ...(draftAccountRouting !== undefined ? { accountRouting: draftAccountRouting } : {}),
    };
    if (nativeImageSubmit.deferSend(followUp, settings)) {
      // Android reads the banner's live region; VoiceOver needs the hold announced.
      if (Platform.OS === "ios") {
        AccessibilityInfo.announceForAccessibility(gt`Sending when ready`);
      }
      return;
    }
    void handleSend(followUp, props.pendingApprovalIds, settings);
  };

  const handleDictationSend = (followUp?: ActiveTurnComposerAction) => {
    // Native paste events can precede the render that disables Send.
    if (!canTapSend || heldSend !== null || nativeImageSubmit.isPending()) return;
    const settings: ComposerDraftSendSettings = {
      runtimeMode: props.selectedThread.runtimeMode,
      modelSelection: currentModelSelection,
      ...(draftAccountRouting !== undefined ? { accountRouting: draftAccountRouting } : {}),
    };
    voiceInput.queueSend(nativeImageSubmit.afterDictation(followUp, settings));
  };
  const submitDraft = isRecordingDictation ? handleDictationSend : sendOrDefer;

  const lockedProviderInstanceId = props.canSwitchProvider
    ? undefined
    : currentModelSelection.instanceId;
  const modelOptions = buildModelOptions(
    serverConfigForCwd(props.serverConfig, props.projectCwd),
    currentModelSelection,
    lockedProviderInstanceId,
    props.selectedThread.projectId,
  );
  const currentModelOption =
    modelOptions.find(
      (option) =>
        option.selection.instanceId === currentModelSelection.instanceId &&
        option.selection.model === currentModelSelection.model,
    ) ?? null;
  const openSettings = () => {
    settingsSheetPresentation.open();
  };

  useFocusEffect(() => {
    if (!settingsRoutePresentedRef.current) {
      return;
    }

    settingsRoutePresentedRef.current = false;
    settingsSheetPresentation.onDismissed();
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes to the native stack's finishTransitioning event to restore the keyboard after a sheet dismisses
  useEffect(
    () =>
      // The native-stack patch exposes UIKit dismissal completion; restore the keyboard then.
      (navigation as unknown as NavigationWithFinishTransitioning).addListener(
        "finishTransitioning",
        settingsSheetPresentation.onStackTransitionsFinished,
      ),
    [navigation, settingsSheetPresentation.onStackTransitionsFinished],
  );

  // Built after the last hook: a call's result used again after a hook costs the memo of every
  // element that reads it.
  const stripAttachments = composerStripAttachments(
    draftAttachments,
    (attachment) => uploadStates[composerAttachmentUploadKey(props.environmentId, attachment.id)],
  );
  const queuedEditAttachments =
    queuedEdit === null ? [] : keptQueuedEditAttachments(queuedEdit.edit, draftContext);
  const attachmentTileCount = stripAttachments.length + pendingNativeImageCount;
  const hasEditingAttachments = queuedEditAttachments.length > 0 || attachmentTileCount > 0;
  const showAttachmentStrip =
    isExpanded ||
    stripAttachments.some((attachment) => voiceMessageDuration(attachment) !== null) ||
    queuedEditAttachments.some((attachment) => voiceMessageDuration(attachment) !== null);
  // Removable attachments: inside the card, or above the focused one-row composer.
  const editingAttachments = hasEditingAttachments ? (
    <>
      {queuedEdit !== null && queuedEditAttachments.length > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerQueuedEditAttachments
            environmentId={props.environmentId}
            attachments={queuedEditAttachments}
            disabled={isEditorLocked}
            onRemove={(attachmentId) => {
              nativeImageSubmit.cancel();
              queuedEdit.onRemoveExistingAttachment(attachmentId);
            }}
          />
        </Animated.View>
      ) : null}
      {stripAttachments.length > 0 || pendingNativeImageCount > 0 ? (
        <Animated.View
          className="px-[14px] pb-2.5 pt-2"
          entering={COMPOSER_ATTACHMENT_ENTERING}
          exiting={FadeOut.duration(120)}
        >
          <ComposerAttachmentStrip
            environmentId={props.environmentId}
            attachments={stripAttachments}
            pendingImageCount={pendingNativeImageCount}
            onRemove={isEditorLocked ? () => undefined : props.onRemoveDraftImage}
            onPressPreview={isEditorLocked ? undefined : onPressPreview}
            onPressVideo={isEditorLocked ? undefined : onPressVideo}
            onPressDocument={
              isEditorLocked
                ? undefined
                : (attachment) =>
                    openDraftDocument({
                      attachmentId: attachment.id,
                      name: attachment.name,
                      mimeType: attachment.mimeType,
                      sizeBytes: attachment.sizeBytes,
                    })
            }
          />
        </Animated.View>
      ) : null}
    </>
  ) : null;

  const effectiveAccountRouting =
    draftAccountRouting !== undefined
      ? draftAccountRouting
      : (props.selectedThread.accountRouting ?? null);
  const activePoolForComposer =
    props.serverConfig && currentModelSelection
      ? findPoolForInstance(
          resolveEffectiveProviderPools({
            settings: props.serverConfig.settings,
            providers: props.serverConfig.providers,
            projectId: props.selectedThread.projectId,
          }),
          currentModelSelection.instanceId,
        )
      : undefined;
  const isAutoInActivePool =
    activePoolForComposer !== undefined &&
    activePoolForComposer.members.length >= 2 &&
    ((effectiveAccountRouting?.mode === "auto" &&
      effectiveAccountRouting.poolId === activePoolForComposer.poolId) ||
      (activePoolForComposer.mode !== "manual" &&
        !(
          effectiveAccountRouting?.mode === "pinned" &&
          effectiveAccountRouting.poolId === activePoolForComposer.poolId
        )));

  const modelControl = (
    // Only the expanded label can truncate; shrinking the icon-only control clips the icon.
    <View className={compactEditor.isExpanded ? "min-w-0 shrink" : "shrink-0"}>
      <ComposerModelControl
        size={usesLargeControls ? "large" : "regular"}
        modelOption={currentModelOption}
        selection={currentModelSelection}
        provider={selectedProviderStatus?.driver}
        reportedSelection={props.reportedModelSelection}
        prompt={draftMessage}
        surfaceColor={composerPanel}
        iconOnly={!compactEditor.isExpanded}
        hideInstanceBadge={isAutoInActivePool}
        onPress={openSettings}
      />
    </View>
  );

  const compactBeforeSend =
    props.compactBeforeSend && !showResumeAction && queuedEdit === null
      ? props.compactBeforeSend
      : null;
  const compactTokens = compactBeforeSend ? formatTokens(compactBeforeSend.tokens) : null;
  const compactControl =
    compactBeforeSend && compactTokens !== null ? (
      <ComposerInlineControl
        size={usesLargeControls ? "large" : "regular"}
        icon="arrow.down.right.and.arrow.up.left"
        label={compactTokens}
        selected={!compactBeforeSend.keepFullHistory}
        showChevron={false}
        disabled={!props.canOperateThread}
        accessibilityLabel={
          compactBeforeSend.keepFullHistory
            ? gt`Next send keeps all ${{ tokens: compactTokens }} tokens of history`
            : gt`Next send compacts ${{ tokens: compactTokens }} tokens of history first`
        }
        accessibilityHint={
          compactBeforeSend.keepFullHistory ? gt`Compacts first` : gt`Keeps the full history`
        }
        onPress={() => {
          nativeImageSubmit.cancel();
          compactBeforeSend.toggleKeepFullHistory();
        }}
      />
    ) : null;

  return (
    <Animated.View
      onLayout={(event) => onHeightChange?.(event.nativeEvent.layout.height)}
      className="px-[12px]"
      style={{
        paddingTop: 6,
        paddingBottom: (props.bottomInset ?? 0) + THREAD_COMPOSER_BOTTOM_GUTTER,
        backgroundColor:
          Platform.OS === "android" ? themeColorWithAlpha(composerPanel, 1) : undefined,
      }}
    >
      {/* Use a plain View: Reanimated Animated.View drops experimental_backgroundImage on Android. */}
      <View
        className={
          Platform.OS === "android"
            ? "hidden"
            : "absolute inset-0 bg-linear-to-b from-screen/0 via-screen/60 to-screen/90"
        }
        pointerEvents="none"
      />
      <Animated.View
        className="relative w-full self-center"
        style={{ maxWidth: props.contentMaxWidth }}
      >
        {props.draftControls}
        {showsCommandMenu || showDictationLevel ? (
          <ComposerPopoverAnchor passthrough={!showsCommandMenu}>
            <View className="gap-2">
              {showsCommandMenu && composerMenu.trigger ? (
                <ComposerCommandPopover
                  items={composerMenu.items}
                  triggerKind={composerMenu.trigger.kind}
                  isLoading={composerMenu.isLoading}
                  error={composerMenu.error}
                  onSelect={async (item) => {
                    if (
                      !showDictationLevel &&
                      voiceInput.dictationEdit.idFor(draftMessage) === undefined
                    ) {
                      composerMenu.onSelect(item);
                      return;
                    }
                    const generation = readResetGeneration();
                    const flushed = await inputRef.current?.flushPendingInput();
                    if (
                      !flushed ||
                      !inputRef.current ||
                      !ownsActiveDraft() ||
                      !voiceInput.canApplySuggestion() ||
                      inFlightThreadIdsRef.current.has(composerOwnerKey) ||
                      generation !== readResetGeneration()
                    )
                      return;
                    composerMenu.onSelect(item, captureComposerDraftInsertion(composerDraftKey));
                  }}
                />
              ) : null}
              {showDictationLevel ? (
                <ComposerDictationLevelPill audioLevels={voiceInput.audioLevels} />
              ) : null}
            </View>
          </ComposerPopoverAnchor>
        ) : null}

        {selectedProviderStatus?.compatibilityAdvisory?.message &&
        (selectedProviderStatus.compatibilityAdvisory.status === "unsupported" ||
          selectedProviderStatus.compatibilityAdvisory.status === "broken") ? (
          <Text
            accessibilityRole={
              selectedProviderStatus.compatibilityAdvisory.status === "broken" ? "alert" : undefined
            }
            accessibilityLiveRegion={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "assertive"
                : "polite"
            }
            className={
              selectedProviderStatus.compatibilityAdvisory.status === "broken"
                ? "bg-danger px-3 py-2 text-xs text-danger-foreground"
                : "px-3 py-2 text-xs text-foreground"
            }
          >
            {selectedProviderStatus.compatibilityAdvisory.message}
          </Text>
        ) : null}
        {/* The menu owns the popover. Let silence wait, but keep other errors dismissible. */}
        {dictationError && !showsCommandMenu ? (
          <ComposerPopoverAnchor passthrough={voiceInput.state.errorCode === "no-speech"}>
            {dictationError}
          </ComposerPopoverAnchor>
        ) : null}
        {modelUnavailable ? (
          <Button
            label={gt`Model unavailable. Open model settings.`}
            tone="text"
            onPress={openSettings}
          />
        ) : null}

        <ComposerSurface
          animateLayout={false}
          style={{
            borderRadius: usesLargeControls ? 31 : 27,
            borderCurve: "circular",
            overflow: "hidden",
            paddingVertical: surfacePaddingVertical,
          }}
        >
          {showsCommandMenu ? dictationError : null}
          {showAttachmentStrip ? editingAttachments : null}
          {heldSend !== null ? (
            <ComposerHeldSendBanner images={heldSend.images} onCancel={nativeImageSubmit.cancel} />
          ) : null}
          {attachmentBlockReason !== null ? (
            <View className="flex-row items-center gap-1.5 px-4 py-1.5">
              <SymbolView
                name="exclamationmark.triangle"
                size={13}
                tintColorClassName="accent-warning-foreground"
                type="monochrome"
              />
              <Text
                accessibilityRole="alert"
                className="min-w-0 flex-1 text-xs text-warning-foreground"
              >
                {attachmentBlockReason}
              </Text>
            </View>
          ) : null}
          <View
            onLayout={(event) => {
              compactEditor.onRowLayout(event);
              setCompactRowWidth(event.nativeEvent.layout.width);
            }}
          >
            <View className="flex-row items-end">
              <ComposerAttachmentButton
                size={usesLargeControls ? "large" : "regular"}
                disabled={isEditorLocked}
                supportsFiles={
                  props.serverConfig?.environment.capabilities.fileAttachments !== undefined
                }
                // Another attachment changes what a held send would carry.
                onPickMedia={(source) => {
                  nativeImageSubmit.cancel();
                  return onPickDraftMedia(source);
                }}
                onPickFiles={() => {
                  nativeImageSubmit.cancel();
                  return onPickDraftFiles();
                }}
              />
              <Animated.View
                ref={rowRef}
                className="min-w-0 flex-1"
                onLayout={compactEditor.onEditorLayout}
                style={[
                  {
                    minWidth:
                      compactEditor.isExpanded || attachmentTileCount > 0 || compactControl !== null
                        ? 0
                        : INLINE_EDITOR_MIN_WIDTH,
                  },
                  compactEditor.containerStyle,
                  compactEditor.isExpanded ? { flex: 0, width: 0 } : undefined,
                ]}
              ></Animated.View>
              {/* TalkBack orders siblings by position; outside this row the editor reads after Send. */}
              <Animated.View style={compactEditor.editorStyle}>
                <ComposerEditor
                  hidden={props.hidden}
                  draftKey={composerDraftKey}
                  environmentId={props.environmentId}
                  onOpenMention={(path) => {
                    Keyboard.dismiss();
                    if (props.isDraft) {
                      navigation.navigate("NewTaskFile", {
                        environmentId: String(props.environmentId),
                        cwd: props.projectCwd ?? undefined,
                        path: fileRoutePathSegments(path),
                      });
                    } else {
                      navigation.navigate("ThreadFile", {
                        environmentId: String(props.environmentId),
                        threadId: String(props.selectedThread.id),
                        path: fileRoutePathSegments(path),
                      });
                    }
                  }}
                  onOpenAttachment={openDraftDocument}
                  chipsInert={!isExpanded}
                  onInertChipPress={() => inputRef.current?.focus()}
                  ref={inputRef}
                  multiline
                  value={draftMessage}
                  // The save uses a draft snapshot; further typing would be discarded on success.
                  readOnly={isEditorLocked}
                  onContextPasteStart={nativeImageSubmit.beginContextPaste}
                  acceptPendingContextPaste={voiceInput.sendPending && !composerLocked}
                  skills={composerMenu.skills}
                  selection={composerMenu.selection}
                  dictationEdit={voiceInput.dictationEdit}
                  onChangeText={(text) => {
                    perfProbe?.key();
                    // Native readOnly blocks new input. Events already accepted before a queued send still belong to this draft.
                    if (composerLocked || !ownsActiveDraft()) return;
                    // Mobile has no Tab key; a leading space has no other use in an empty draft.
                    const acceptedSuggestion = offeredPromptSuggestion !== null && text === " ";
                    const nextText = acceptedSuggestion ? offeredPromptSuggestion : text;
                    onChangeDraftMessage(nextText);
                    if (acceptedSuggestion) {
                      const end = offeredPromptSuggestion.length;
                      // The typed space's caret is reported next and would be paired with the suggestion.
                      acceptedSuggestionRef.current = offeredPromptSuggestion;
                      // UIKit places its caret after the typed space once this edit returns.
                      requestAnimationFrame(() =>
                        inputRef.current?.setSelection({ start: end, end }),
                      );
                    }
                    if (
                      !props.isDraft &&
                      !props.activeThreadBusy &&
                      nextText.length > 0 &&
                      selectedProviderStatus?.acceptsDraftActivity === true
                    ) {
                      reportDraftActivity(
                        scopeThreadRef(props.environmentId, props.selectedThread.id),
                      );
                    }
                  }}
                  onSelectionChange={(selection) => {
                    const accepted = acceptedSuggestionRef.current;
                    acceptedSuggestionRef.current = null;
                    if (accepted === null) {
                      composerMenu.onSelectionChange(selection);
                      return;
                    }
                    const caret = { start: accepted.length, end: accepted.length };
                    rememberComposerDraftSelection(composerDraftKey, accepted, caret);
                    composerMenu.onSelectionChange(caret);
                  }}
                  onPasteImages={(uris) => {
                    if (isEditorLocked) return;
                    void nativeImageSubmit.pasteImages(uris);
                  }}
                  onPasteImagesRead={(images) =>
                    isEditorLocked ? undefined : nativeImageSubmit.readPastedImages(images)
                  }
                  onPasteText={(paste) => {
                    if (composerLocked || !ownsActiveDraft()) return;
                    const insertPaste = () => {
                      const insertion = replaceTextSelection({
                        value: paste.value,
                        selection: paste.selection,
                        text: paste.text,
                      });
                      const selection = { start: insertion.cursor, end: insertion.cursor };
                      onChangeDraftMessage(insertion.value);
                      composerMenu.onSelectionChange(selection);
                    };
                    const capabilities = props.serverConfig?.environment.capabilities;
                    const advertisedMax = capabilities?.fileAttachments?.maxUploadBytes;
                    const maxBytes =
                      advertisedMax === undefined
                        ? null
                        : clampFileAttachmentUploadBytes(advertisedMax);
                    const wouldExceedInputLimit =
                      paste.value.length -
                        Math.max(0, paste.selection.end - paste.selection.start) +
                        paste.text.length >
                      PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
                    const canAttach =
                      maxBytes !== null &&
                      countComposerDraftAttachmentsAfterSelection(composerDraftKey, {
                        text: paste.value,
                        ...paste.selection,
                      }) < PROVIDER_SEND_TURN_MAX_ATTACHMENTS &&
                      new TextEncoder().encode(paste.text).byteLength <= maxBytes;
                    if (
                      pastedTextDisposition({
                        text: paste.text,
                        wouldExceedInputLimit,
                        canAttach: true,
                      }) === "attachment"
                    ) {
                      if (!canAttach && !wouldExceedInputLimit) {
                        insertPaste();
                        return;
                      }
                      const finish = nativeImageSubmit.beginTextPaste();
                      if (canAttach) {
                        void onNativePasteText(paste).then(finish, () => finish(false));
                      } else {
                        finish(false);
                        Dialog.alert(
                          gt`Pasted text is too large for this message`,
                          gt`Remove some text or an attachment, then paste again.`,
                        );
                      }
                      return;
                    }
                    insertPaste();
                  }}
                  placeholder={editorPlaceholder}
                  placeholderHint={editorPlaceholderHint}
                  onFocus={handleFocus}
                  onBlur={handleBlur}
                  onSubmit={(alternate) => {
                    if (isRecordingDictation) {
                      handleDictationSend(
                        alternate && sendPresentation.alternate !== null
                          ? sendPresentation.alternate
                          : undefined,
                      );
                      return;
                    }
                    const submit = resolveComposerSubmit({
                      alternate,
                      presentation: sendPresentation,
                      hasContent,
                      held: heldSend !== null,
                      canSteerNext: onSteerNextQueued !== undefined,
                    });
                    if (submit.kind === "steer-next") onSteerNextQueued?.();
                    else sendOrDefer(submit.followUp);
                  }}
                  onRecallPrompt={recallPrompt}
                  submitTitle={sendPresentation.label}
                  alternateSubmitTitle={
                    sendPresentation.alternate === null
                      ? sendPresentation.label
                      : messages(FOLLOW_UP_ACTION_LABEL[sendPresentation.alternate])
                  }
                  {...compactEditor.editorProps}
                  textStyle={{
                    ...bodyText,
                    color: foregroundColor,
                  }}
                />
              </Animated.View>
              {!showAttachmentStrip && attachmentTileCount > 0 ? (
                <View className="h-[44px] shrink-0 flex-row items-center gap-1 pl-1">
                  {stripAttachments.slice(0, compactAttachmentLimit).map((attachment) => (
                    <ComposerAttachmentThumbnail
                      environmentId={props.environmentId}
                      key={attachment.id}
                      attachment={attachment}
                      size={30}
                      borderRadius={8}
                      compact
                      onPressPreview={isEditorLocked ? undefined : onPressPreview}
                      onPressVideo={isEditorLocked ? undefined : onPressVideo}
                    />
                  ))}
                  {Array.from(
                    {
                      length: Math.min(
                        pendingNativeImageCount,
                        Math.max(0, compactAttachmentLimit - stripAttachments.length),
                      ),
                    },
                    (_, index) => (
                      <ComposerPendingImageTile
                        key={`pending-${index}`}
                        size={30}
                        borderRadius={8}
                      />
                    ),
                  )}
                  {attachmentTileCount > compactAttachmentLimit ? (
                    <View className="size-[30px] items-center justify-center rounded-lg bg-subtle-strong">
                      <Text className="text-foreground-muted text-2xs font-oni-bold">
                        +{attachmentTileCount - compactAttachmentLimit}
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : null}
              <View
                className="min-w-0 shrink flex-row items-center"
                style={
                  compactEditor.isExpanded ? { flex: 1, justifyContent: "flex-end" } : undefined
                }
              >
                <Animated.View
                  key={compactEditor.isExpanded ? "expanded" : "compact"}
                  className="min-w-0 shrink flex-row items-center"
                  entering={compactEditor.toolbarControlsEntering}
                >
                  {compactControl}
                  {modelControl}
                </Animated.View>
                <ComposerDictationCancelAction
                  size={usesLargeControls ? "large" : "regular"}
                  state={voiceInput.state}
                  onCancel={voiceInput.cancel}
                />
                <ComposerDictationButton
                  size={usesLargeControls ? "large" : "regular"}
                  state={voiceInput.state}
                  statusLabel={voicePresentation.statusLabel}
                  rawAudio={acceptsAudio && rawAudioEnabled === true}
                  isAvailable={voiceInput.isAvailable}
                  disabled={isSubmissionLocked}
                  onStart={startVoiceInput}
                  onStop={voiceInput.stop}
                  onCancel={voiceInput.cancel}
                />
                {showStopAction && !dictationOwnsSend ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={gt`Stop agent`}
                    icon="stop.fill"
                    variant="danger"
                    disabled={!props.canOperateThread}
                    onPress={props.onStopThread}
                  />
                ) : showResumeAction && !dictationOwnsSend ? (
                  <ComposerActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={gt`Resume thread`}
                    icon="play"
                    disabled={!props.canOperateThread || resumingQueue}
                    onPress={() => void handleResumeQueue()}
                  />
                ) : (
                  <SendActionButton
                    size={usesLargeControls ? "large" : "regular"}
                    accessibilityLabel={
                      heldSend !== null ? gt`Sending when ready` : (sendBlockedReason ?? sendLabel)
                    }
                    presentation={sendPresentation}
                    disabled={!canTapSend || heldSend !== null}
                    busy={heldSend !== null}
                    onSend={submitDraft}
                  />
                )}
              </View>
            </View>
          </View>
        </ComposerSurface>

        {props.connectionState === "connected" && operateDenied ? (
          <Text className="pt-2 text-xs text-foreground-muted">
            <T>This connection cannot control this task. You can still edit your draft.</T>
          </Text>
        ) : null}
      </Animated.View>

      <VideoPreviewModal source={previewVideo} onRequestClose={closePreview} />
      <FilePreviewModal source={previewFile} onRequestClose={closePreview} onDraw={onDrawPreview} />
      {drawing ? (
        <DraftImageAnnotationEditor
          draftKey={drawing.draftKey}
          attachment={drawing.attachment}
          onClose={() => setDrawing(null)}
        />
      ) : null}
    </Animated.View>
  );
};
