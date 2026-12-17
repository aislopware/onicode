import { activeCodeExecOfTurnItem } from "@onicode/shared/orchestrationV2PendingBackgroundWork";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { CodeExecStopButton } from "./CodeExecStopButton";
import { MemorySavedUndo } from "./MemorySavedUndo";
import { memorySavedOfToolOutput } from "@onicode/shared/toolOutput";
import { ProposedPlanCard } from "./ProposedPlanCard";
import {
  WorkLogLabel,
  WorkLogBlock,
  WorkLogRows,
  WorkLogIconSlot,
  WorkLogPressable,
} from "./work-log-layout";
import { QuestionAnswerHistory } from "./QuestionAnswerHistory";
import { McpSignInSheet, type McpSignInTarget } from "./McpSignInSheet";
import { ThreadCommandOutput, useCommandOutputStreaming } from "./thread-command-output";
import {
  getQuestionAnswerHistory,
  userInputRequestQuestions,
} from "@onicode/client-runtime/work-log/user-input";
import * as Haptics from "expo-haptics";
import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { Image } from "expo-image";
import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { MaskedView } from "@expo/ui/community/masked-view";
import type { LegendListRef } from "@legendapp/list/react-native";
import { AnimatedLegendList } from "@legendapp/list/reanimated";
import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  Animated as NativeAnimated,
  type ColorValue,
  Easing as NativeEasing,
  Pressable,
  ScrollView,
  StyleSheet,
  useAnimatedValue,
  View,
} from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";
import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  type EnvironmentId,
  type RunId,
  type ScopedThreadRef,
  type ServerSettings,
  type ThreadId,
  type TurnItemId,
  MessageId,
  type ToolActivityIcon,
} from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import * as DateTime from "effect/DateTime";
import { workspacePreparationRetryRunIds } from "@onicode/client-runtime/state/turn-item-presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useQuietThreadStructure } from "../../state/use-thread-detail";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { commandNotificationLabel } from "@onicode/shared/toolActivity";
import { toolActivityFaviconUrl } from "@onicode/shared/favicon";
import { isAgentMcpServerOff } from "@onicode/shared/agentTools";
import { highlightedCodeNodes } from "./highlightedCodeNodes";
import { useMarkdownCodeHighlight } from "./markdownCodeHighlightState";
import { highlightCommand, type HighlightedLines } from "../../lib/highlights";
import {
  commandHighlightLanguage,
  withVisibleControlCharacters,
} from "@onicode/client-runtime/work-log/command-label";

import { AppText as Text, type AppTextProps } from "../../components/ui/AppText";
import { OniMark } from "../../components/OniMark";
import { BrowserAppIcon } from "./BrowserAppIcon";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { THREAD_WORK_ROW_MIN_HEIGHT, type deriveThreadWorkLogSizing } from "../../lib/layout";
import {
  formatItemFullDetail,
  formatLiveThoughtPreview,
  formatLiveThoughtSteps,
  type LiveThoughtStep,
  type ThreadFeedActivity,
  type ThreadFeedStreamingTextSource,
  type WorkRowCopyRequest,
  workEntryRowLabel,
  workspaceRelativeLines,
} from "../../lib/threadActivity";
import {
  isJsonToolText,
  threadReadTarget,
  toolArgumentLanguage,
  toolCallLines,
  turnItemOutputImages,
  turnItemOutputText,
} from "@onicode/client-runtime/work-log/item-detail";
import { useTurnItemDetail } from "../../state/queries";
import {
  resolveThreadWorkGroupInitialScroll,
  type ThreadWorkGroupScrollPosition,
} from "./thread-feed-scroll-position";
import {
  resolveWorkEntryToolPresentation,
  threadReadSentence,
  threadReadStatus,
  toolGroupAction,
  type ToolGroupSummaryKind,
  workEntryViewedImagePath,
} from "@onicode/client-runtime/work-log/presentation";
import { resolveTaskStepDisplayState } from "@onicode/client-runtime/state/task-list";
import { notificationChildThreadId } from "@onicode/client-runtime/state/thread-execution";
import type { MarkdownImageRenderer } from "../../native/SelectableMarkdownText";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { FilePreviewGallery } from "../../components/ui/FilePreviewGallery";
import { ThreadMarkdownImage } from "./ThreadMarkdownImage";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { hourCycleOption } from "./messageTimestamp";
import { useSystem24HourClock } from "./useMessageTimeFormatter";
import Animated, {
  Easing as ReanimatedEasing,
  FadeIn,
  FadeOut,
  LinearTransition,
  ReduceMotion,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useAssetUrl } from "../../state/assets";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";
import { useThreadShellTitle } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { SHIMMER_PAUSE_MS, SHIMMER_SWEEP_MS } from "./work-shimmer-steps";
import { useMcpServerIcon } from "./McpServerIconsContext";
import { TaskChecklistCard } from "./TaskChecklist";

const SHIMMER_WIDTH = 88;
const SHIMMER_ICON_AND_GAP_WIDTH = 30;
const NEGATIVE_ONE = new NativeAnimated.Value(-1);
export const THREAD_DISCLOSURE_TRANSITION_MS = 180;
const WORK_LOG_LAYOUT_TRANSITION = LinearTransition.duration(THREAD_DISCLOSURE_TRANSITION_MS);
const WORK_LOG_DETAIL_ENTER_TRANSITION = FadeIn.duration(140);
const WORK_LOG_DETAIL_EXIT_TRANSITION = FadeOut.duration(120);
const LIVE_STEP_GLIDE_EASING = ReanimatedEasing.bezier(0.19, 1, 0.22, 1);
const LIVE_STEP_EXIT_EASING = ReanimatedEasing.bezier(0.22, 1, 0.36, 1);
const LIVE_STEP_OLDER_SLOT_HEIGHT = 26;
const LIVE_STEP_EARLIER_HEIGHT = 22;
const REASONING_GROUP_MAX_HEIGHT = 384;
const REASONING_GROUP_SHELL_MAX_HEIGHT = REASONING_GROUP_MAX_HEIGHT + 8;
const MAX_REVEALED_MOBILE_CACHE = 64;
const revealedMobileReasoningGroups = new Set<string>();
const revealedMobileLiveRails = new Set<string>();

function markMobileRevealed(cache: Set<string>, key: string): boolean {
  if (!key) return false;
  if (cache.has(key)) return true;
  if (cache.size >= MAX_REVEALED_MOBILE_CACHE) {
    const oldest = cache.values().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.add(key);
  return false;
}

function liveStepEntering() {
  "worklet";
  return {
    initialValues: {
      opacity: 0,
      transform: [{ translateY: 7 }],
    },
    animations: {
      opacity: withTiming(1, { duration: 240, easing: LIVE_STEP_GLIDE_EASING }),
      transform: [{ translateY: withTiming(0, { duration: 260, easing: LIVE_STEP_GLIDE_EASING }) }],
    },
  };
}
type WorkContentIcon =
  | AppSymbolName
  | "browser"
  | "computer"
  | "device"
  | "onicode"
  | "pull-request";

function WorkLogIcon(props: {
  readonly icon: WorkContentIcon;
  readonly color: ColorValue;
  readonly colorClassName?: string;
  readonly highlighted?: boolean;
}) {
  const colorClassName = props.highlighted ? "accent-foreground" : props.colorClassName;
  if (props.icon === "onicode") return <OniMark unit={1} />;
  if (props.icon === "computer") {
    return (
      <BrowserAppIcon
        size={14}
        {...(colorClassName ? { colorClassName } : { color: props.color })}
      />
    );
  }
  return (
    <SymbolView
      name={
        props.icon === "pull-request"
          ? PullRequestGlyph.pullRequest
          : props.icon === "browser"
            ? { ios: "globe", android: "public" }
            : props.icon === "device"
              ? { ios: "iphone", android: "smartphone" }
              : props.icon
      }
      size={14}
      weight="medium"
      {...(colorClassName ? { tintColorClassName: colorClassName } : { tintColor: props.color })}
      type="monochrome"
    />
  );
}

export function ThreadDisclosureChevron(props: {
  readonly expanded: boolean;
  readonly collapsedDirection: "right" | "down";
  readonly size: number;
  readonly tintColor?: ColorValue;
  readonly tintColorClassName?: string;
}) {
  const expandedAngle = props.collapsedDirection === "right" ? 90 : 180;
  const rotation = useSharedValue(props.expanded ? expandedAngle : 0);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- drives the chevron's Reanimated rotation value when the expanded state changes
  useLayoutEffect(() => {
    rotation.set(
      withTiming(props.expanded ? expandedAngle : 0, {
        duration: THREAD_DISCLOSURE_TRANSITION_MS,
        reduceMotion: ReduceMotion.System,
      }),
    );
  }, [expandedAngle, props.expanded, rotation]);

  const rotationStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${rotation.value}deg` }],
  }));

  return (
    <Animated.View
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      style={[{ width: props.size, height: props.size }, rotationStyle]}
    >
      <SymbolView
        name={props.collapsedDirection === "right" ? "chevron.right" : "chevron.down"}
        size={props.size}
        {...(props.tintColor !== undefined ? { tintColor: props.tintColor } : {})}
        {...(props.tintColorClassName !== undefined
          ? { tintColorClassName: props.tintColorClassName }
          : {})}
        type="monochrome"
      />
    </Animated.View>
  );
}

function ShimmerWorkContent(props: {
  readonly textClassName?: string;
  readonly compact?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly highlighted: boolean;
  readonly icon: WorkContentIcon;
  readonly iconNode?: ReactNode;
  readonly iconSubtleColor: ColorValue;
  readonly label: string;
  readonly onTextLayout?: ComponentProps<typeof Text>["onTextLayout"];
  readonly showIcon: boolean;
  readonly themeAppearance?: "light" | "dark";
  readonly toolIcon?: ToolActivityIcon;
}) {
  return (
    <View className="flex-row items-center gap-1.5">
      {props.showIcon ? (
        <View className="h-6 w-6 shrink-0 items-center justify-center">
          {props.iconNode !== undefined ? (
            props.iconNode
          ) : props.toolIcon && props.environmentId ? (
            <ToolActivityIconView
              environmentId={props.environmentId}
              icon={props.toolIcon}
              fallback={props.icon}
              fallbackColor={props.iconSubtleColor}
              themeAppearance={props.themeAppearance ?? "light"}
            />
          ) : (
            <WorkLogIcon
              icon={props.icon}
              color={props.iconSubtleColor}
              highlighted={props.highlighted}
            />
          )}
        </View>
      ) : null}
      <Text
        className={cn(
          "min-w-0 shrink",
          props.compact ? "text-xs" : "text-sm",
          props.highlighted ? "text-foreground" : "text-foreground-muted",
          props.textClassName,
        )}
        numberOfLines={1}
        onTextLayout={props.onTextLayout}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function ShimmeringWorkContent(props: {
  readonly className?: string;
  readonly textClassName?: string;
  readonly compact?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly icon: WorkContentIcon;
  readonly iconNode?: ReactNode;
  readonly iconSubtleColor: ColorValue;
  readonly label: string;
  readonly showIcon: boolean;
  readonly themeAppearance?: "light" | "dark";
  readonly toolIcon?: ToolActivityIcon;
}) {
  const rowWidth = useRef(0);
  const textWidth = useRef(0);
  const [sweepSpan, setSweepSpan] = useState(0);
  const appIsActive = useAppActive();
  const reducedMotion = useReduceMotionEnabled();
  const screenIsFocused = useIsFocused();
  // Native-driver Animated sweep so CoreAnimation / RenderThread runs the
  // interpolation smoothly without Reanimated commit contention.
  const sweepProgress = useAnimatedValue(0, { useNativeDriver: true });
  const gradientId = `work-shimmer-${useId().replaceAll(":", "")}`;
  const iconWidth = props.showIcon ? SHIMMER_ICON_AND_GAP_WIDTH : 0;
  const shimmering = !reducedMotion && appIsActive && screenIsFocused;

  const updateSweepSpan = () => {
    if (rowWidth.current <= 0) return;
    const measured =
      textWidth.current > 0
        ? Math.min(rowWidth.current, iconWidth + Math.ceil(textWidth.current))
        : rowWidth.current;
    if (measured > 0) {
      setSweepSpan((prev) => (Math.abs(prev - measured) > 4 ? measured : prev));
    }
  };

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- starts and stops the native-driver shimmer loop while visible and active
  useEffect(() => {
    sweepProgress.setValue(0);
    if (!shimmering || sweepSpan <= 0) return;
    const loop = NativeAnimated.loop(
      NativeAnimated.sequence([
        NativeAnimated.timing(sweepProgress, {
          toValue: 1,
          duration: SHIMMER_SWEEP_MS,
          easing: NativeEasing.linear,
          useNativeDriver: true,
        }),
        NativeAnimated.delay(SHIMMER_PAUSE_MS),
      ]),
    );
    loop.start();
    return () => {
      loop.stop();
    };
  }, [shimmering, sweepSpan, sweepProgress]);

  const { sweepTranslateX, counterSweepTranslateX } = useMemo(() => {
    const translate = sweepProgress.interpolate({
      inputRange: [0, 1],
      outputRange: [-SHIMMER_WIDTH, Math.max(SHIMMER_WIDTH, sweepSpan)],
    });
    return {
      sweepTranslateX: translate,
      counterSweepTranslateX: NativeAnimated.multiply(translate, NEGATIVE_ONE),
    };
  }, [sweepProgress, sweepSpan]);

  return (
    <View
      className={cn("min-w-0 flex-1 overflow-hidden", props.className)}
      onLayout={(event) => {
        rowWidth.current = event.nativeEvent.layout.width;
        updateSweepSpan();
      }}
    >
      <ShimmerWorkContent
        textClassName={props.textClassName}
        compact={props.compact}
        environmentId={props.environmentId}
        highlighted={false}
        icon={props.icon}
        iconNode={props.iconNode}
        iconSubtleColor={props.iconSubtleColor}
        label={props.label}
        showIcon={props.showIcon}
        themeAppearance={props.themeAppearance}
        toolIcon={props.toolIcon}
        onTextLayout={(event) => {
          textWidth.current = event.nativeEvent.lines[0]?.width ?? 0;
          updateSweepSpan();
        }}
      />
      {shimmering && sweepSpan > 0 ? (
        // As wide as the row, so the highlighted copy lays out like the row without a measured
        // width. The mask is the SHIMMER_WIDTH window at its left edge.
        <NativeAnimated.View
          pointerEvents="none"
          accessible={false}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[StyleSheet.absoluteFill, { transform: [{ translateX: sweepTranslateX }] }]}
        >
          <MaskedView
            style={StyleSheet.absoluteFill}
            maskElement={
              <Svg width={SHIMMER_WIDTH} height="100%">
                <Defs>
                  <LinearGradient id={gradientId} x1="0%" x2="100%" y1="0%" y2="0%">
                    <Stop offset="0" stopColor="white" stopOpacity={0} />
                    <Stop offset="0.15" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="0.35" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.5" stopColor="white" stopOpacity={1} />
                    <Stop offset="0.65" stopColor="white" stopOpacity={0.55} />
                    <Stop offset="0.85" stopColor="white" stopOpacity={0.12} />
                    <Stop offset="1" stopColor="white" stopOpacity={0} />
                  </LinearGradient>
                </Defs>
                <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
              </Svg>
            }
          >
            <NativeAnimated.View
              style={{ width: "100%", transform: [{ translateX: counterSweepTranslateX }] }}
            >
              <ShimmerWorkContent
                textClassName={props.textClassName}
                compact={props.compact}
                environmentId={props.environmentId}
                highlighted
                icon={props.icon}
                iconNode={props.iconNode}
                iconSubtleColor={props.iconSubtleColor}
                label={props.label}
                showIcon={props.showIcon}
                themeAppearance={props.themeAppearance}
                toolIcon={props.toolIcon}
              />
            </NativeAnimated.View>
          </MaskedView>
        </NativeAnimated.View>
      ) : null}
    </View>
  );
}

function workRowSymbolName(icon: ThreadFeedActivity["icon"]): WorkContentIcon {
  switch (icon) {
    case "agent":
      return "robot";
    case "alert":
      return { ios: "exclamationmark.triangle", android: "error" };
    case "browser":
      return { ios: "safari", android: "public" };
    case "check":
      return { ios: "checkmark", android: "check" };
    case "checklist":
      return "checkmark.circle";
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "computer":
      return "computer";
    case "code":
      return "chevron.left.forwardslash.chevron.right";
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "eye":
      return { ios: "eye", android: "visibility" };
    case "globe":
      return { ios: "globe", android: "public" };
    case "search":
      return "magnifyingglass";
    case "stop":
      return "stop.fill";
    case "hammer":
      return { ios: "hammer", android: "construction" };
    case "lock":
      return { ios: "lock", android: "lock" };
    case "message":
      return { ios: "bubble.left", android: "chat_bubble" };
    case "warning":
      return { ios: "xmark", android: "close" };
    case "wrench":
      return { ios: "wrench", android: "build" };
    case "zap":
      return { ios: "bolt", android: "bolt" };
  }
}

// Animate only fresh rows; virtualization remounts old rows during scrolling.
const FRESH_ROW_WINDOW_MS = 3_000;
function isFreshRow(createdAt: string): boolean {
  const timestamp = Date.parse(createdAt);
  return Number.isFinite(timestamp) && Date.now() - timestamp < FRESH_ROW_WINDOW_MS;
}

// Match min-h-8; disable exact sizing when native accessibility scaling can exceed it.
const WORK_ROW_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;
const WORK_ROW_GAP = 1;
const WORK_LOG_BOTTOM_MARGIN = 3.5;
const WORK_GROUP_MAX_HEIGHT = 256;
const WORK_GROUP_EDGE_FADE_HEIGHT = 12;

export const WORK_GROUP_TOGGLE_HEIGHT = THREAD_WORK_ROW_MIN_HEIGHT;

function workLogRowsHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  rowHeight = WORK_ROW_HEIGHT,
): number {
  return activities.length * rowHeight + Math.max(0, activities.length - 1) * WORK_ROW_GAP;
}

export function collapsedWorkLogHeight(
  activities: ReadonlyArray<ThreadFeedActivity>,
  continues = false,
): number {
  const bottomMargin = continues ? 0 : WORK_LOG_BOTTOM_MARGIN;
  if (activities.length === 0) {
    return 0;
  }
  if (activities[0]?.projectedItem.item.type === "subagent") {
    return bottomMargin + WORK_ROW_HEIGHT;
  }
  const height = workLogRowsHeight(activities);
  return (
    bottomMargin +
    (activities[0]?.groupedToolDetail ? Math.min(height, WORK_GROUP_MAX_HEIGHT) : height)
  );
}

export type RenderReasoning = (
  text: string,
  options?: { readonly sourceId?: MessageId; readonly copyThought?: boolean },
) => ReactNode;

interface ThreadWorkLogProps {
  readonly continuesWorkLog?: boolean | undefined;
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly anchorKey: string;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot?: string | null | undefined;
  readonly copiedRowId: string | null;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly scrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
  readonly iconSubtleColor: ColorValue;
  readonly edgeFadeColor: string;
  readonly themeAppearance: "light" | "dark";
  readonly onCopyRow: (request: WorkRowCopyRequest) => void;
  /** `groupId` is the group a lone call stands in for; it opens and closes with the row. */
  readonly onToggleRow: (rowId: string, anchorKey: string, groupId?: string) => void;
  readonly renderImage: MarkdownImageRenderer;
  readonly renderReasoning: RenderReasoning;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}

export function ThreadWorkLog(props: ThreadWorkLogProps) {
  const fetchTurnItem = useAtomQueryRunner(orchestrationEnvironment.turnItem, {
    reportFailure: false,
  });
  const handleCopyRow = (request: Omit<WorkRowCopyRequest, "fetchTurnItem">) => {
    props.onCopyRow({
      ...request,
      fetchTurnItem: async (input, signal) => {
        const result = await fetchTurnItem(
          { environmentId: props.environmentId, input },
          { signal },
        );
        return result._tag === "Success" ? result.value.item : null;
      },
    });
  };
  const renderRow = (row: ThreadFeedActivity) => (
    <ThreadWorkLogRow
      key={row.id}
      row={row}
      anchorKey={props.anchorKey}
      copied={props.copiedRowId === row.id}
      detailRef={props.detailRef}
      expanded={props.expandedRows[row.id] ?? false}
      environmentId={props.environmentId}
      workspaceRoot={props.workspaceRoot}
      iconSubtleColor={props.iconSubtleColor}
      onCopyRow={handleCopyRow}
      onToggleRow={props.onToggleRow}
      renderImage={props.renderImage}
      renderReasoning={props.renderReasoning}
      onPressPreview={props.onPressPreview}
      themeAppearance={props.themeAppearance}
    />
  );

  if (props.activities.length === 0) {
    return null;
  }

  const plan = props.activities[0]?.projectedItem.item;
  if (plan?.type === "proposed_plan") {
    return (
      <ProposedPlanCard
        environmentId={props.environmentId}
        workspaceRoot={props.workspaceRoot}
        markdown={plan.markdown}
        renderMarkdown={(text) =>
          props.renderReasoning(text, { sourceId: MessageId.make(plan.id) })
        }
      />
    );
  }

  if (
    props.activities[0]?.groupedToolDetail &&
    props.activities.every((row) => row.projectedItem.item.type === "reasoning")
  ) {
    return (
      <WorkLogBlock continues={props.continuesWorkLog}>
        <ThreadReasoningGroup
          activities={props.activities}
          detailRef={props.detailRef}
          environmentId={props.environmentId}
          edgeFadeColor={props.edgeFadeColor}
          renderReasoning={props.renderReasoning}
        />
      </WorkLogBlock>
    );
  }

  return (
    <WorkLogBlock continues={props.continuesWorkLog}>
      {props.activities[0]?.groupedToolDetail ? (
        <ThreadWorkGroupList
          activities={props.activities}
          edgeFadeColor={props.edgeFadeColor}
          expandedRows={props.expandedRows}
          groupId={props.anchorKey}
          rowSizing={props.rowSizing}
          scrollPositions={props.scrollPositions}
          renderRow={renderRow}
        />
      ) : (
        <WorkLogRows>{props.activities.map(renderRow)}</WorkLogRows>
      )}
    </WorkLogBlock>
  );
}

function ThreadReasoningGroupEntry(props: {
  readonly row: ThreadFeedActivity;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly renderReasoning: RenderReasoning;
}) {
  const gt = useGT();
  const reasoning =
    props.row.projectedItem.item.type === "reasoning" ? props.row.projectedItem.item : null;
  const liveReasoningText = useAtomValue(
    props.row.lifecycleStatus === "inProgress" && reasoning?.streaming && props.detailRef != null
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, reasoning.id)
      : NO_STREAMING_TEXT,
  );
  const fetchedDetail = useTurnItemDetail(
    props.row.fetchesDetail
      ? { environmentId: props.environmentId, row: props.row.projectedItem }
      : null,
  );
  const fetchedItem = fetchedDetail.data?.item;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const text =
    fetchedReasoning !== null
      ? fetchedReasoning.text
      : (liveReasoningText ?? props.row.workEntry.detail ?? "");
  const status =
    !props.row.fetchesDetail || fetchedReasoning !== null
      ? null
      : fetchedDetail.error
        ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
        : fetchedDetail.data
          ? gt`Output is no longer available.`
          : gt`Loading output…`;
  return (
    <View>
      {text ? props.renderReasoning(text, { copyThought: status === null }) : null}
      {status ? (
        <Text className="mt-1 font-mono text-2xs leading-normal text-foreground-muted">
          {status}
        </Text>
      ) : null}
    </View>
  );
}

function ThreadReasoningGroup(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly edgeFadeColor: string;
  readonly renderReasoning: RenderReasoning;
}) {
  const reducedMotion = useReduceMotionEnabled();
  const groupKey = props.activities.map((activity) => activity.id).join("\0");
  const alreadyRevealed = revealedMobileReasoningGroups.has(groupKey);
  const startOpen = reducedMotion || alreadyRevealed;
  const scrollOffset = useSharedValue(0);
  const contentHeight = useSharedValue(0);
  const viewportHeight = useSharedValue(0);
  const revealHeight = useSharedValue(startOpen ? REASONING_GROUP_SHELL_MAX_HEIGHT : 0);
  const revealOpacity = useSharedValue(startOpen ? 1 : 0);
  const revealedRef = useRef(startOpen);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- records first reveal and immediately unclips if reduced motion is enabled
  useEffect(() => {
    markMobileRevealed(revealedMobileReasoningGroups, groupKey);
    if (reducedMotion) {
      revealedRef.current = true;
      revealHeight.set(REASONING_GROUP_SHELL_MAX_HEIGHT);
      revealOpacity.set(1);
    }
  }, [groupKey, reducedMotion, revealHeight, revealOpacity]);

  const onScroll = useAnimatedScrollHandler((event) => {
    scrollOffset.set(event.contentOffset.y);
  });
  const revealStyle = useAnimatedStyle(() => ({
    maxHeight: reducedMotion ? REASONING_GROUP_SHELL_MAX_HEIGHT : revealHeight.value,
    opacity: reducedMotion ? 1 : revealOpacity.value,
    overflow: "hidden",
  }));
  const bottomFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(
      1,
      Math.max(0, contentHeight.value - viewportHeight.value - scrollOffset.value) /
        WORK_GROUP_EDGE_FADE_HEIGHT,
    ),
  }));

  const handleContentHeight = (height: number) => {
    contentHeight.set(height);
    if (reducedMotion || height <= 0) return;
    const clamped = Math.min(height + 8, REASONING_GROUP_SHELL_MAX_HEIGHT);
    if (!revealedRef.current) {
      revealedRef.current = true;
      revealHeight.set(
        withTiming(clamped, {
          duration: 240,
          easing: LIVE_STEP_GLIDE_EASING,
        }),
      );
      revealOpacity.set(
        withTiming(1, {
          duration: 180,
          easing: LIVE_STEP_EXIT_EASING,
        }),
      );
    } else {
      revealHeight.set(clamped);
    }
  };

  return (
    <Animated.View style={revealStyle}>
      <View className="ml-3.5 mt-0.5 mb-1.5 border-l border-border pl-4">
        <Animated.ScrollView
          nestedScrollEnabled
          className="max-h-96"
          contentContainerClassName="py-1"
          scrollEventThrottle={16}
          onScroll={onScroll}
          onLayout={(event) => {
            viewportHeight.set(event.nativeEvent.layout.height);
          }}
          onContentSizeChange={(_width, height) => {
            handleContentHeight(height);
          }}
        >
          {props.activities.map((row) => (
            <ThreadReasoningGroupEntry
              key={row.id}
              row={row}
              detailRef={props.detailRef}
              environmentId={props.environmentId}
              renderReasoning={props.renderReasoning}
            />
          ))}
        </Animated.ScrollView>
        <Animated.View
          pointerEvents="none"
          className="absolute inset-x-0 bottom-0"
          style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, bottomFadeStyle]}
        >
          <EdgeFade color={props.edgeFadeColor} direction="up" />
        </Animated.View>
      </View>
    </Animated.View>
  );
}

const WORK_GROUP_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataAppend: true },
} as const;

function ThreadWorkGroupList(props: {
  readonly activities: ReadonlyArray<ThreadFeedActivity>;
  readonly edgeFadeColor: string;
  readonly expandedRows: Readonly<Record<string, boolean>>;
  readonly groupId: string;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly scrollPositions: Map<string, ThreadWorkGroupScrollPosition>;
  readonly renderRow: (row: ThreadFeedActivity) => ReactNode;
}) {
  const estimatedRowsHeight = workLogRowsHeight(
    props.activities,
    props.rowSizing.estimatedRowHeight,
  );
  const savedPosition = props.scrollPositions.get(props.groupId);
  const initialPosition = props.activities.some((row) => row.id === savedPosition?.rowId)
    ? savedPosition
    : undefined;
  const initialScrollIndex = resolveThreadWorkGroupInitialScroll(props.activities, initialPosition);
  const listRef = useRef<LegendListRef>(null);
  const previousTextSize = useRef(props.rowSizing.textSizeKey);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- clears the list's cached row sizes when the text size changes
  useLayoutEffect(() => {
    if (previousTextSize.current === props.rowSizing.textSizeKey) return;
    previousTextSize.current = props.rowSizing.textSizeKey;
    listRef.current?.clearCaches({ mode: "sizes" });
  }, [props.rowSizing.textSizeKey]);
  const loadedRef = useRef(false);
  const [contentHeight, setContentHeight] = useState(estimatedRowsHeight);
  const height = Math.min(contentHeight, WORK_GROUP_MAX_HEIGHT);
  const scrollOffset = useSharedValue(initialPosition?.scrollOffset ?? 0);
  const sharedValues = { scrollOffset };

  // Each edge fades only while content continues past it. Scroll offset stays
  // on the UI thread; only content-size changes update React state.
  const topFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(1, Math.max(0, scrollOffset.value) / WORK_GROUP_EDGE_FADE_HEIGHT),
  }));
  const bottomFadeStyle = useAnimatedStyle(() => ({
    opacity: Math.min(
      1,
      Math.max(0, contentHeight - height - scrollOffset.value) / WORK_GROUP_EDGE_FADE_HEIGHT,
    ),
  }));
  const rememberPosition = (scroll: number) => {
    if (!loadedRef.current) return;
    const position = listRef.current?.anchorVisibleContent({ hold: false });
    if (!position) return;
    props.scrollPositions.set(props.groupId, {
      rowId: position.key,
      offsetWithinRow: position.offset,
      scrollOffset: scroll,
    });
  };
  const handleMetricsChange = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    setContentHeight(Math.max(1, metrics.contentLength));
    rememberPosition(metrics.scroll);
  };
  const handleReady = () => {
    loadedRef.current = true;
    handleMetricsChange();
  };
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes to LegendList's totalSize state to report content height in the same commit
  useLayoutEffect(() => {
    const state = listRef.current?.getState();
    if (!state) return;
    handleMetricsChange();
    const stops = [
      state.listen("totalSize", handleMetricsChange),
      state.listen("footerSize", handleMetricsChange),
      state.listen("headerSize", handleMetricsChange),
    ];
    return () => {
      for (const stop of stops) stop();
    };
  }, [handleMetricsChange]);
  const getFixedItemSize = (row: ThreadFeedActivity, index: number) =>
    props.expandedRows[row.id] || props.rowSizing.fixedRowHeight === undefined
      ? undefined
      : props.rowSizing.fixedRowHeight + (index < props.activities.length - 1 ? WORK_ROW_GAP : 0);
  const renderItem = ({ item, index }: { item: ThreadFeedActivity; index: number }) => (
    <View className={index < props.activities.length - 1 ? "pb-px" : undefined}>
      {props.renderRow(item)}
    </View>
  );

  return (
    <View style={{ height, overflow: "hidden" }}>
      {/* oxlint-disable-next-line onicode/require-registered-list-scroll -- Nested in a fixed-height card inside the thread feed, which owns the header's scroll view. */}
      <AnimatedLegendList
        ref={listRef}
        data={props.activities}
        dataKey={props.groupId}
        keyExtractor={workLogRowKey}
        estimatedItemSize={props.rowSizing.estimatedRowHeight + WORK_ROW_GAP}
        getFixedItemSize={getFixedItemSize}
        initialScrollIndex={initialScrollIndex}
        recycleItems={false}
        extraData={props.renderRow}
        renderItem={renderItem}
        sharedValues={sharedValues}
        onReady={handleReady}
        onScroll={handleMetricsChange}
        onLayout={handleMetricsChange}
        maintainScrollAtEnd={WORK_GROUP_MAINTAIN_SCROLL_AT_END}
        maintainScrollAtEndThreshold={1 / Math.max(1, height)}
        maintainVisibleContentPosition
        nestedScrollEnabled
        directionalLockEnabled
        showsVerticalScrollIndicator
        scrollsToTop={false}
        bounces={false}
        keyboardShouldPersistTaps="handled"
        style={{ height }}
      />
      <Animated.View
        pointerEvents="none"
        className="absolute inset-x-0 top-0"
        style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, topFadeStyle]}
      >
        <EdgeFade color={props.edgeFadeColor} direction="down" />
      </Animated.View>
      <Animated.View
        pointerEvents="none"
        className="absolute inset-x-0 bottom-0"
        style={[{ height: WORK_GROUP_EDGE_FADE_HEIGHT }, bottomFadeStyle]}
      >
        <EdgeFade color={props.edgeFadeColor} direction="up" />
      </Animated.View>
    </View>
  );
}

/** A screen-colored gradient painted over the list edge that still has content past it. */
function EdgeFade(props: { readonly color: string; readonly direction: "up" | "down" }) {
  const gradientId = `work-group-fade-${useId().replaceAll(":", "")}`;
  return (
    <Svg width="100%" height="100%">
      <Defs>
        <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
          <Stop
            offset={0}
            stopColor={props.color}
            stopOpacity={props.direction === "down" ? 1 : 0}
          />
          <Stop
            offset={1}
            stopColor={props.color}
            stopOpacity={props.direction === "down" ? 0 : 1}
          />
        </LinearGradient>
      </Defs>
      <Rect width="100%" height="100%" fill={`url(#${gradientId})`} />
    </Svg>
  );
}

function workLogRowKey(row: ThreadFeedActivity): string {
  return row.id;
}

const NO_RETRYABLE_RUNS: ReadonlySet<RunId> = new Set();
/** The feed's runs whose workspace preparation can be retried, found once per thread update. */
export const WorkspacePreparationRetryRunsContext = createContext(NO_RETRYABLE_RUNS);

export function useWorkspacePreparationRetryRunIds(ref: ScopedThreadRef | null) {
  const projection = useQuietThreadStructure(ref)?.projection;
  const key = projection
    ? [...workspacePreparationRetryRunIds(projection.runs, projection.turnItems)].join("\n")
    : "";
  return useMemo(
    (): ReadonlySet<RunId> =>
      key === "" ? NO_RETRYABLE_RUNS : new Set(key.split("\n") as RunId[]),
    [key],
  );
}

function WorkspacePreparationRetryButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly inline?: boolean;
}) {
  const gt = useGT();
  const retry = useAtomCommand(threadEnvironment.retryWorkspacePreparation, "retry setup");
  const [busy, setBusy] = useState(false);
  return (
    <View className={props.inline ? "shrink-0" : "ml-7 mt-2"}>
      <Button
        label={gt`Retry`}
        tone="secondary"
        accessibilityLabel={gt`Retry workspace preparation`}
        disabled={busy}
        onPress={() => {
          setBusy(true);
          void Haptics.selectionAsync();
          void retry({
            environmentId: props.environmentId,
            input: { threadId: props.threadId, runId: props.runId },
          }).finally(() => setBusy(false));
        }}
        icon="arrow.clockwise"
      />
    </View>
  );
}

function ToolCodeText({
  code,
  language,
  theme,
}: {
  readonly code: string;
  readonly language: "typescript" | "html" | "json";
  readonly theme: "light" | "dark";
}) {
  const lines = useMarkdownCodeHighlight({ code, language, theme, enabled: true });
  return <HighlightedCodeText code={code} lines={lines} />;
}

export function CommandCodeText({
  command,
  theme,
  ...textProps
}: Pick<AppTextProps, "numberOfLines" | "onTextLayout"> & {
  readonly command: string;
  readonly theme: "light" | "dark";
}) {
  const code = withVisibleControlCharacters(command.trim());
  const lines = useMemo(
    () => highlightCommand(code, commandHighlightLanguage(code), theme),
    [code, theme],
  );
  return <HighlightedCodeText code={code} lines={lines} {...textProps} />;
}

function HighlightedCodeText({
  code,
  lines,
  ...textProps
}: Pick<AppTextProps, "numberOfLines" | "onTextLayout"> & {
  readonly code: string;
  readonly lines: HighlightedLines | null;
}) {
  const highlighted = lines ? highlightedCodeNodes(lines) : undefined;
  return (
    <Text selectable className="font-mono text-2xs leading-normal text-foreground" {...textProps}>
      {highlighted ?? code}
    </Text>
  );
}

// Rows that aren't sign-in notices read this, so every row reads an atom.
const NOT_SIGNED_IN = Atom.make(false);
const NO_SETTINGS = Atom.make<ServerSettings | null>(null);
const NO_STREAMING_TEXT = Atom.make<string | null>(null);
const NO_TARGET_ENVIRONMENT = Atom.make(null);

function ThreadReadWorkLogLink(props: {
  readonly target: ScopedThreadRef;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly title: string;
  readonly linked: boolean;
  readonly checkLinked: boolean;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const open = useOpenLinkedThread();
  const openLinked = useOpenLinkedThreadRead();
  const links = useLinkedEnvironments(
    props.checkLinked ? props.sourceEnvironmentId : null,
    props.checkLinked ? [props.target.environmentId] : [],
  );
  const label = links.get(props.target.environmentId);
  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={gt`Open thread ${{ title: props.title }}`}
      hitSlop={6}
      className="size-7 shrink-0 items-center justify-center rounded-md active:bg-subtle"
      onPress={() => {
        if (props.linked || label !== undefined) {
          openLinked(
            props.target,
            {
              viaEnvironmentId: props.sourceEnvironmentId,
              label: label ?? props.target.environmentId,
            },
            props.title,
          );
        } else {
          open(props.target);
        }
      }}
    >
      <SymbolView name="arrow.up.right" size={12} tintColor={props.iconColor} type="monochrome" />
    </Pressable>
  );
}

const ThreadWorkLogRow = function ThreadWorkLogRow(
  props: Omit<
    ThreadWorkLogProps,
    | "continuesWorkLog"
    | "activities"
    | "copiedRowId"
    | "edgeFadeColor"
    | "expandedRows"
    | "onCopyRow"
    | "rowSizing"
    | "scrollPositions"
  > & {
    readonly row: ThreadFeedActivity;
    readonly copied: boolean;
    readonly expanded: boolean;
    readonly onCopyRow: (request: Omit<WorkRowCopyRequest, "fetchTurnItem">) => void;
  },
) {
  const { row, expanded } = props;
  const gt = useGT();
  const is24Hour = useSystem24HourClock();
  const locale = useFormattingLocale();
  const messages = useMessages();
  const toolPresentation = resolveWorkEntryToolPresentation(row.workEntry, undefined, messages);
  const serverIcon = useMcpServerIcon(
    row.workEntry.toolSource?.key ?? toolPresentation?.mcpServerKey,
  );
  const openLinkedThread = useOpenLinkedThread();
  const readTarget = threadReadTarget(row.projectedItem.item, props.environmentId);
  const readRef = readTarget?.ref ?? null;
  const remoteRead = readRef !== null && readRef.environmentId !== props.environmentId;
  const targetConnectionPhase = useAtomValue(
    remoteRead
      ? environmentPresentations.presentationAtom(readRef.environmentId)
      : NO_TARGET_ENVIRONMENT,
    (environment) => environment?.connection.phase ?? null,
  );
  const targetConnected = targetConnectionPhase === "connected";
  const readShellTitle = useThreadShellTitle(readRef);
  const retryableRuns = use(WorkspacePreparationRetryRunsContext);
  const readTitleLookup = useEnvironmentQuery(
    readRef && readShellTitle === null && (!remoteRead || targetConnected)
      ? orchestrationEnvironment.threadTitles({
          environmentId: readRef.environmentId,
          input: { threadIds: [readRef.threadId] },
        })
      : null,
  );
  const lookedUpTitle = readRef ? readTitleLookup.data?.[readRef.threadId] : undefined;
  const readTitle =
    readShellTitle?.trim() ||
    (typeof lookedUpTitle === "string" ? lookedUpTitle.trim() : "") ||
    readTarget?.title;

  const canSignInToMcp = useAtomValue(
    threadEnvironment.mcpSignInStart.permissionAtom(props.environmentId),
  );
  const [mcpSignInOpen, setMcpSignInOpen] = useState(false);
  const signInNotice = row.projectedItem.item;
  const mcpSignedIn = useAtomValue(
    signInNotice.type === "system_notice" && signInNotice.mcpSignIn !== undefined
      ? threadEnvironment.mcpSignedInAtom(props.environmentId, {
          threadId: signInNotice.threadId,
          server: signInNotice.mcpSignIn.server,
          noticeAt: DateTime.toEpochMillis(signInNotice.updatedAt),
        })
      : NOT_SIGNED_IN,
  );
  const noticeSettings = useAtomValue(
    signInNotice.type === "system_notice" && signInNotice.mcpSignIn !== undefined
      ? serverEnvironment.settingsValueAtom(props.environmentId)
      : NO_SETTINGS,
  );
  const mcpTurnedOff =
    noticeSettings !== null &&
    signInNotice.type === "system_notice" &&
    signInNotice.mcpSignIn !== undefined &&
    signInNotice.mcpSignIn.onicode !== true &&
    isAgentMcpServerOff(noticeSettings, signInNotice.mcpSignIn.server);
  const streamsOutput =
    useCommandOutputStreaming(props.environmentId) &&
    row.projectedItem.item.type === "command_execution";
  const fetchedDetail = useTurnItemDetail(
    expanded && row.fetchesDetail && !streamsOutput
      ? { environmentId: props.environmentId, row: row.projectedItem }
      : null,
  );
  const reasoning = row.projectedItem.item.type === "reasoning" ? row.projectedItem.item : null;
  const liveReasoningText = useAtomValue(
    row.lifecycleStatus === "inProgress" && reasoning?.streaming && props.detailRef != null
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, reasoning.id)
      : NO_STREAMING_TEXT,
  );
  const failureItem = row.projectedItem.item;
  if (failureItem.type === "error" && failureItem.status === "failed") {
    const warning = failureItem.failure.class === "usage_limit";
    const timestamp = new Date(row.createdAt);
    const resetAt = failureItem.failure.resetAt;
    // The reset time is the viewer's local time; naming the zone keeps it unambiguous.
    const resetTime = resetAt
      ? `${new Date(resetAt).toLocaleString(locale, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
          ...hourCycleOption(is24Hour),
        })} (${new Intl.DateTimeFormat().resolvedOptions().timeZone})`
      : null;
    const label = warning
      ? resetTime
        ? gt`Usage limit reached. Retry after ${{ resetTime }}.`
        : gt`Usage limit reached.`
      : row.summary;
    const errorRow = (
      <WorkLogPressable
        accessibilityLabel={
          warning
            ? label
            : gt`${{ summary: row.summary }}: ${{ message: failureItem.failure.message }}`
        }
        accessibilityHint={gt`Long press to copy.`}
        onLongPress={() => props.onCopyRow({ row, fetchedItem: null, isRead: false })}
      >
        <View className="flex-1 py-1">
          <View className="flex-row items-center gap-1.5">
            <WorkLogIconSlot>
              <WorkLogIcon
                icon="exclamationmark.circle"
                color={props.iconSubtleColor}
                colorClassName={warning ? "accent-warning-foreground" : "accent-danger-foreground"}
              />
            </WorkLogIconSlot>
            <Text
              className={
                warning
                  ? "min-w-0 flex-1 font-oni-medium text-sm text-warning-foreground"
                  : "min-w-0 flex-1 font-oni-medium text-sm text-adaptive-rose-600-400"
              }
            >
              {label}
            </Text>
            {props.copied ? (
              <Text className="pr-1 font-oni-medium text-3xs text-adaptive-emerald-600-400">
                <T>Copied</T>
              </Text>
            ) : null}
            <Text
              accessibilityLabel={timestamp.toLocaleString(locale, hourCycleOption(is24Hour))}
              className="shrink-0 text-xs text-foreground-muted"
            >
              {timestamp.toLocaleString(locale, {
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
                ...hourCycleOption(is24Hour),
              })}
            </Text>
          </View>
          {!warning ? (
            <Text selectable className="ml-7 text-sm text-foreground">
              {failureItem.failure.message}
            </Text>
          ) : null}
        </View>
      </WorkLogPressable>
    );
    // Keep interactive buttons outside WorkLogPressable so iOS accessibility does not collapse
    // them into the pressable error row.
    const retryRunId =
      failureItem.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE &&
      failureItem.runId !== null &&
      retryableRuns.has(failureItem.runId)
        ? failureItem.runId
        : null;
    const verificationUrl = failureItem.failure.verificationUrl;
    return retryRunId === null && verificationUrl === undefined ? (
      errorRow
    ) : (
      <View>
        {errorRow}
        {retryRunId !== null ? (
          <WorkspacePreparationRetryButton
            environmentId={props.environmentId}
            threadId={failureItem.threadId}
            runId={retryRunId}
          />
        ) : null}
        {verificationUrl !== undefined ? (
          <View className="ml-7 mt-1.5 pb-1">
            <Button
              label={gt`Verify Google account`}
              size="compact"
              tone="secondary"
              onPress={() => void tryOpenExternalUrl(verificationUrl, "provider-auth")}
            />
          </View>
        ) : null}
      </View>
    );
  }
  const notifiedSubagentThreadId =
    row.projectedItem.item.type === "notification"
      ? notificationChildThreadId(row.projectedItem.item.source)
      : undefined;
  const notice = row.projectedItem.item;
  const activeExec = activeCodeExecOfTurnItem(row.projectedItem.item);
  const memorySaved =
    row.projectedItem.item.type === "dynamic_tool"
      ? memorySavedOfToolOutput(row.projectedItem.item.output)
      : [];
  const mcpSignInTarget: McpSignInTarget | null =
    canSignInToMcp &&
    notice.type === "system_notice" &&
    notice.mcpSignIn !== undefined &&
    notice.providerThreadId !== null
      ? {
          threadId: notice.threadId,
          providerThreadId: notice.providerThreadId,
          server: notice.mcpSignIn.server,
          ...(notice.mcpSignIn.onicode === true ? { onicode: true as const } : {}),
        }
      : null;
  // Signed in or turned off, the notice is an ordinary row again.
  const opensMcpSignIn = mcpSignInTarget !== null && !mcpSignedIn && !mcpTurnedOff;
  // A sign-in notice opens its sheet instead; a nested button would be out of VoiceOver's reach.
  const canExpand = row.canExpand && notifiedSubagentThreadId === undefined && !opensMcpSignIn;
  const fetchedItem = fetchedDetail.data?.item ?? null;
  const fetchedReasoning = fetchedItem?.type === "reasoning" ? fetchedItem : null;
  const reasoningText = reasoning
    ? fetchedReasoning !== null
      ? fetchedReasoning.text
      : (liveReasoningText ?? reasoning.text)
    : null;
  const workEntry =
    liveReasoningText !== null && liveReasoningText !== row.workEntry.detail
      ? { ...row.workEntry, detail: liveReasoningText }
      : row.workEntry;
  const reasoningStatus =
    !expanded || reasoning === null || !row.fetchesDetail || fetchedReasoning !== null
      ? null
      : fetchedDetail.error
        ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
        : fetchedDetail.data
          ? gt`Output is no longer available.`
          : gt`Loading output…`;
  const isRead = toolGroupAction(row.workEntry) === "read";
  const shownItem = fetchedItem ?? row.projectedItem.item;
  const todoList = shownItem.type === "todo_list" ? shownItem : null;
  const call =
    expanded && !isRead && shownItem.type === "command_execution"
      ? toolCallLines({ command: shownItem.input })
      : expanded && !isRead && shownItem.type === "dynamic_tool"
        ? toolCallLines({ args: shownItem.input })
        : expanded && shownItem.type === "file_search"
          ? toolCallLines({ args: { pattern: shownItem.pattern } })
          : expanded && shownItem.type === "web_search"
            ? toolCallLines({ args: { query: shownItem.patterns?.join(", ") } })
            : null;
  const failedExitCode =
    call && shownItem.type === "command_execution" && shownItem.exitCode
      ? shownItem.exitCode
      : null;
  const fullDetail =
    expanded &&
    !reasoning &&
    !todoList &&
    !call &&
    !row.workEntry.questionAnswer &&
    !(shownItem.type === "notification" && row.fetchesDetail)
      ? fetchedItem && !isRead
        ? formatItemFullDetail(row.projectedItem, fetchedItem)
        : row.fullDetailIsPaths
          ? workspaceRelativeLines(row.getFullDetail(), props.workspaceRoot)
          : row.getFullDetail()
      : null;
  const outputImages = expanded && fetchedItem ? turnItemOutputImages(fetchedItem) : [];
  const viewedImagePath = workEntryViewedImagePath(row.workEntry);
  const fetchedOutput =
    !expanded || streamsOutput || reasoning !== null
      ? null
      : shownItem.type === "file_search" || shownItem.type === "web_search"
        ? turnItemOutputText(shownItem)
        : fetchedItem
          ? (turnItemOutputText(fetchedItem) ??
            (fetchedItem.type === "notification"
              ? fetchedItem.summary
              : fullDetail || outputImages.length > 0 || viewedImagePath
                ? null
                : gt`No output.`))
          : fetchedDetail.error
            ? gt`Couldn't load output: ${{ error: fetchedDetail.error }}`
            : row.fetchesDetail
              ? fetchedDetail.data
                ? gt`Output is no longer available.`
                : gt`Loading output…`
              : null;
  const exitLine =
    failedExitCode === null ? null : (
      <Text className="mt-1.5 font-mono text-2xs leading-normal text-danger-foreground">
        exit {failedExitCode}
      </Text>
    );
  const rowLabel =
    row.groupStandIn?.label ?? workEntryRowLabel(workEntry, false, messages, props.workspaceRoot);
  const readStatus = readTitle ? threadReadStatus(rowLabel, workEntry, messages) : null;
  const readLabel =
    readTitle && readStatus ? threadReadSentence(readStatus, readTitle, messages) : null;
  const previewText = readLabel ?? rowLabel;
  const answer = workEntry.questionAnswer;
  const history = answer
    ? getQuestionAnswerHistory(answer, userInputRequestQuestions(row.projectedItem.item), messages)
    : null;
  const answerPreview = history?.preview;
  const accessiblePreview = [previewText, answerPreview].filter(Boolean).join(": ");
  const displayText =
    readLabel ??
    row.groupStandIn?.label ??
    workEntryRowLabel(workEntry, expanded, messages, props.workspaceRoot);
  const commandNotice =
    notice.type === "notification" && notice.summary === displayText
      ? commandNotificationLabel(notice)
      : undefined;
  const isSystemNotice = row.projectedItem.item.type === "system_notice";
  const isUsageLimit =
    row.projectedItem.item.type === "error" &&
    row.projectedItem.item.failure.class === "usage_limit" &&
    row.projectedItem.item.status !== "completed";
  const iconIsDestructive =
    !isSystemNotice && !isUsageLimit && (row.icon === "alert" || row.icon === "warning");
  const failed = row.status === "failure";
  const toolIcon = row.workEntry.toolIcon ?? row.workEntry.toolSource?.icon ?? serverIcon;
  const icon = reasoning ? "brain" : (toolPresentation?.icon ?? workRowSymbolName(row.icon));

  return (
    <Animated.View
      layout={WORK_LOG_LAYOUT_TRANSITION}
      className="overflow-hidden"
      {...(isFreshRow(row.createdAt) ? { entering: FadeIn.duration(200) } : {})}
    >
      <WorkLogPressable
        trailing={
          readRef && readTitle && readLabel ? (
            <ThreadReadWorkLogLink
              target={readRef}
              sourceEnvironmentId={props.environmentId}
              title={readTitle}
              linked={remoteRead && targetConnectionPhase === null}
              checkLinked={remoteRead && !targetConnected}
              iconColor={props.iconSubtleColor}
            />
          ) : row.projectedItem.visibility === "local" &&
            notice.type === "run_interrupt_result" &&
            notice.runId !== null &&
            retryableRuns.has(notice.runId) ? (
            <WorkspacePreparationRetryButton
              inline
              environmentId={props.environmentId}
              threadId={notice.threadId}
              runId={notice.runId}
            />
          ) : memorySaved.length > 0 ? (
            <MemorySavedUndo
              environmentId={props.environmentId}
              itemId={row.projectedItem.item.id}
              saved={memorySaved}
            />
          ) : null
        }
        accessibilityRole={
          notifiedSubagentThreadId !== undefined
            ? "link"
            : canExpand || opensMcpSignIn
              ? "button"
              : undefined
        }
        accessibilityLabel={
          failed
            ? gt`${{ preview: accessiblePreview }}, tool call failed`
            : mcpSignInTarget !== null && mcpSignedIn
              ? gt`${{ preview: accessiblePreview }}, signed in`
              : mcpSignInTarget !== null && mcpTurnedOff
                ? gt`${{ preview: accessiblePreview }}, turned off`
                : accessiblePreview
        }
        accessibilityHint={
          notifiedSubagentThreadId !== undefined
            ? gt`Opens this agent's thread. Long press to copy.`
            : opensMcpSignIn
              ? gt`Opens the sign-in. Long press to copy.`
              : canExpand
                ? expanded
                  ? gt`Double tap to hide full details. Long press to copy.`
                  : gt`Double tap to show full details. Long press to copy.`
                : gt`Long press to copy.`
        }
        accessibilityState={canExpand ? { expanded } : undefined}
        onPress={() => {
          if (notifiedSubagentThreadId !== undefined) {
            openLinkedThread({
              environmentId: String(props.environmentId),
              threadId: String(notifiedSubagentThreadId),
            });
            return;
          }
          if (opensMcpSignIn) {
            void Haptics.selectionAsync();
            setMcpSignInOpen(true);
            return;
          }
          if (canExpand) {
            void Haptics.selectionAsync();
            props.onToggleRow(row.id, props.anchorKey, row.groupStandIn?.groupId);
          }
        }}
        onLongPress={() =>
          props.onCopyRow({
            row,
            fetchedItem:
              fetchedItem ??
              (reasoning !== null &&
              liveReasoningText !== null &&
              liveReasoningText !== reasoning.text
                ? { ...reasoning, text: liveReasoningText }
                : null),
            isRead,
          })
        }
      >
        {row.live && !expanded ? (
          <ShimmeringWorkContent
            environmentId={props.environmentId}
            icon={icon}
            iconSubtleColor={props.iconSubtleColor}
            label={displayText}
            showIcon
            themeAppearance={props.themeAppearance}
            toolIcon={toolIcon}
          />
        ) : (
          <>
            <WorkLogIconSlot>
              {toolIcon ? (
                <ToolActivityIconView
                  environmentId={props.environmentId}
                  icon={toolIcon}
                  fallback={icon}
                  fallbackColor={props.iconSubtleColor}
                  themeAppearance={props.themeAppearance}
                />
              ) : (
                <WorkLogIcon
                  icon={icon}
                  color={props.iconSubtleColor}
                  colorClassName={
                    isUsageLimit
                      ? "accent-warning-foreground"
                      : iconIsDestructive
                        ? "accent-adaptive-rose-600-400"
                        : failed
                          ? "accent-danger-foreground/40"
                          : undefined
                  }
                />
              )}
            </WorkLogIconSlot>
            {todoList !== null ? (
              (() => {
                const todoTotal = todoList.steps.length;
                const todoDone = todoList.steps.filter(
                  (step) => step.status === "completed",
                ).length;
                const todoHasFailure = todoList.steps.some(
                  (step) => resolveTaskStepDisplayState(step) === "failed",
                );
                const todoCurrent =
                  todoList.steps.find((step) => step.status === "running") ??
                  todoList.steps.find((step) => step.status === "pending");
                return (
                  <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
                    <Text className="shrink-0 text-sm text-foreground-muted">{gt`Tasks`}</Text>
                    <Text
                      className={cn(
                        "shrink-0 text-xs font-oni-medium tabular-nums",
                        todoHasFailure
                          ? "text-danger-foreground"
                          : todoDone === todoTotal && todoTotal > 0
                            ? "text-adaptive-emerald-600-400"
                            : "text-foreground-muted",
                      )}
                    >
                      {todoDone}/{todoTotal}
                    </Text>
                    {!expanded && todoTotal > 0 ? (
                      <>
                        <Text className="shrink-0 text-sm text-foreground-tertiary">·</Text>
                        <Text
                          numberOfLines={1}
                          className={cn(
                            "min-w-0 flex-1 text-sm",
                            todoCurrent?.status === "running"
                              ? "text-foreground"
                              : "text-foreground-muted",
                          )}
                        >
                          {todoCurrent?.text ?? gt`All done`}
                        </Text>
                      </>
                    ) : null}
                  </View>
                );
              })()
            ) : commandNotice ? (
              <View className="min-w-0 flex-1 flex-row items-baseline">
                <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
                  {commandNotice.label}
                </Text>
                <Text numberOfLines={1} className="text-sm text-foreground-muted">
                  {commandNotice.suffix}
                </Text>
              </View>
            ) : answerPreview ? (
              <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
                <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
                  {displayText}
                </Text>
                <Text
                  numberOfLines={1}
                  className={cn(
                    "max-w-[50%] text-sm",
                    expanded ? "text-foreground-muted" : "text-foreground",
                  )}
                >
                  {answerPreview}
                </Text>
              </View>
            ) : (
              <WorkLogLabel
                tone={isUsageLimit ? "warning" : iconIsDestructive ? "danger" : "default"}
              >
                {displayText}
              </WorkLogLabel>
            )}
          </>
        )}

        <View className="shrink-0 flex-row items-center gap-px">
          {props.copied ? (
            <Text className="pr-1 font-oni-medium text-3xs text-adaptive-emerald-600-400">
              <T>Copied</T>
            </Text>
          ) : mcpSignInTarget !== null ? (
            <Text
              className={cn(
                "pr-1 font-oni-medium text-sm",
                mcpSignedIn
                  ? "text-adaptive-emerald-600-400"
                  : mcpTurnedOff
                    ? "text-foreground-muted"
                    : "text-primary",
              )}
            >
              {mcpSignedIn ? <T>Signed in</T> : mcpTurnedOff ? <T>Turned off</T> : <T>Sign in</T>}
            </Text>
          ) : null}
          {failed && toolIcon !== undefined ? (
            <View
              className="h-4 w-4 items-center justify-center"
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <SymbolView
                name="xmark"
                size={11}
                tintColorClassName="accent-danger-foreground/40"
                type="monochrome"
              />
            </View>
          ) : null}
          <View className="h-4 w-4 items-center justify-center">
            {canExpand ? (
              <ThreadDisclosureChevron
                expanded={expanded}
                collapsedDirection="down"
                size={11}
                tintColor={props.iconSubtleColor}
              />
            ) : null}
          </View>
        </View>
      </WorkLogPressable>
      {activeExec ? (
        // Outside the pressable row, so VoiceOver reaches the button on its own.
        <View className="ml-7 flex-row items-center gap-2 pb-1">
          <Text className="text-xs text-foreground-muted">
            {activeExec.queued
              ? gt({ context: "state of a background script" })`Queued`
              : activeExec.callCount === undefined
                ? gt({ context: "state of a background script" })`Running`
                : gt`${plural(
                    { count: activeExec.callCount },
                    {
                      one: part`Running · ${{ count: activeExec.callCount }} call`,
                      other: part`Running · ${{ count: activeExec.callCount }} calls`,
                    },
                  )}`}
          </Text>
          <CodeExecStopButton
            environmentId={props.environmentId}
            threadId={row.projectedItem.item.threadId}
            execId={activeExec.execId}
          />
        </View>
      ) : null}
      {mcpSignInOpen && mcpSignInTarget !== null ? (
        <McpSignInSheet
          environmentId={props.environmentId}
          target={mcpSignInTarget}
          onClose={() => setMcpSignInOpen(false)}
        />
      ) : null}

      {expanded &&
      (reasoning ||
        todoList ||
        fullDetail ||
        call ||
        fetchedOutput ||
        viewedImagePath ||
        outputImages.length > 0 ||
        row.workEntry.questionAnswer) ? (
        <Animated.View
          entering={WORK_LOG_DETAIL_ENTER_TRANSITION}
          exiting={WORK_LOG_DETAIL_EXIT_TRANSITION}
          layout={WORK_LOG_LAYOUT_TRANSITION}
        >
          {todoList !== null ? (
            <View className="mt-1 mb-1.5 pl-6">
              <TaskChecklistCard steps={todoList.steps} explanation={todoList.explanation} />
            </View>
          ) : (
            <View
              className={
                reasoning ? "ml-3.5 mt-1 mb-1.5 border-l border-border pl-4 py-0.5" : "pb-1 pt-0.5"
              }
            >
              {history ? (
                <QuestionAnswerHistory
                  environmentId={props.environmentId}
                  entries={history.entries}
                />
              ) : null}
              {viewedImagePath ? (
                <View className="pb-1.5">
                  {props.renderImage({ href: viewedImagePath, alt: null, title: null })}
                </View>
              ) : null}
              <FilePreviewGallery
                value={outputImages.map((resource) => ({
                  kind: "image",
                  environmentId: props.environmentId,
                  resource,
                }))}
              >
                {outputImages.map((resource) => (
                  <View key={resource.index} className="pb-1.5">
                    <ThreadMarkdownImage
                      environmentId={props.environmentId}
                      resource={resource}
                      alt={null}
                      onPressPreview={props.onPressPreview}
                    />
                  </View>
                ))}
              </FilePreviewGallery>
              <ScrollView
                nestedScrollEnabled
                directionalLockEnabled
                showsVerticalScrollIndicator
                className="max-h-60"
                contentContainerStyle={{ paddingRight: 8 }}
              >
                {reasoningText !== null ? (
                  <View>
                    {reasoningText ? props.renderReasoning(reasoningText) : null}
                    {reasoningStatus ? (
                      <Text className="mt-1 font-mono text-2xs leading-normal text-foreground-muted">
                        {reasoningStatus}
                      </Text>
                    ) : null}
                  </View>
                ) : call ? (
                  [
                    call.command ? (
                      <CommandCodeText
                        key="command"
                        command={call.command}
                        theme={props.themeAppearance}
                      />
                    ) : null,
                    ...(call.args ?? []).map((argument) => {
                      const { key, text, inlineJson } = argument;
                      const language = toolArgumentLanguage(
                        argument,
                        shownItem.type === "dynamic_tool" ? shownItem : undefined,
                      );
                      const value = language ? (
                        <ToolCodeText
                          code={text}
                          language={language}
                          theme={props.themeAppearance}
                        />
                      ) : (
                        text
                      );
                      return language && !inlineJson ? (
                        <View key={key}>
                          <Text className="font-mono text-2xs leading-normal text-foreground-muted">
                            {key}
                          </Text>
                          {value}
                        </View>
                      ) : (
                        <Text
                          key={key}
                          selectable
                          className="font-mono text-2xs leading-normal text-foreground"
                        >
                          {key} {value}
                        </Text>
                      );
                    }),
                    call.argsText,
                  ]
                    .filter((line) => Boolean(line))
                    .map(
                      (line, index) =>
                        /* oxlint-disable react/no-array-index-key -- Log lines are stateless positions within this output. */ typeof line ===
                        "string" ? (
                          <Text
                            key={`${index}:${line}`}
                            selectable
                            className="font-mono text-2xs leading-normal text-foreground"
                          >
                            {isJsonToolText(line) ? (
                              <ToolCodeText
                                code={line}
                                language="json"
                                theme={props.themeAppearance}
                              />
                            ) : (
                              line
                            )}
                          </Text>
                        ) : (
                          line
                        ) /* oxlint-enable react/no-array-index-key */,
                    )
                ) : fullDetail ? (
                  <Text
                    selectable
                    className="font-mono text-2xs leading-normal text-foreground-muted"
                  >
                    {isJsonToolText(fullDetail) ? (
                      <ToolCodeText
                        code={fullDetail}
                        language="json"
                        theme={props.themeAppearance}
                      />
                    ) : (
                      fullDetail
                    )}
                  </Text>
                ) : null}
                {fetchedOutput ? (
                  <Text
                    selectable
                    className={cn(
                      "font-mono text-2xs leading-normal text-foreground-muted",
                      (!call || call.command || call.args || call.argsText) && "mt-1.5",
                    )}
                  >
                    {isJsonToolText(fetchedOutput) ? (
                      <ToolCodeText
                        code={fetchedOutput}
                        language="json"
                        theme={props.themeAppearance}
                      />
                    ) : (
                      fetchedOutput
                    )}
                  </Text>
                ) : null}
                {streamsOutput ? null : exitLine}
              </ScrollView>
              {streamsOutput ? (
                <>
                  <ThreadCommandOutput
                    environmentId={props.environmentId}
                    threadId={row.projectedItem.sourceThreadId}
                    itemId={row.projectedItem.sourceItemId}
                    themeAppearance={props.themeAppearance}
                  />
                  {exitLine}
                </>
              ) : null}
            </View>
          )}
        </Animated.View>
      ) : null}
    </Animated.View>
  );
};

export function ThreadWorkGroupToggle(props: {
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly expanded: boolean;
  readonly hiddenCount: number;
  readonly iconSubtleColor: import("react-native").ColorValue;
  readonly summary: string;
  readonly summaryKind: ToolGroupSummaryKind;
  readonly summaryToolIcon?:
    | "browser"
    | "computer"
    | "device"
    | "onicode"
    | "pull-request"
    | "brain";
  readonly themeAppearance: "light" | "dark";
  readonly toolSurface?: import("@onicode/contracts").ToolActivitySurface;
  readonly toolIcon?: ToolActivityIcon;
  /** The group's tool source, for an icon Onicode found that the provider didn't send. */
  readonly toolSourceKey?: string | undefined;
  readonly hasFailure: boolean;
  readonly shimmer: boolean;
  readonly thought?: string | undefined;
  readonly thoughtSteps?: ReadonlyArray<LiveThoughtStep> | undefined;
  readonly hiddenThoughtSteps?: number | undefined;
  readonly streamingThoughtItemId?: TurnItemId | undefined;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const reducedMotion = useReduceMotionEnabled();
  const serverIcon = useMcpServerIcon(props.toolSourceKey);
  const liveReasoningText = useAtomValue(
    props.detailRef != null && props.streamingThoughtItemId !== undefined
      ? environmentThreadDetails.reasoningTextAtom(props.detailRef, props.streamingThoughtItemId)
      : NO_STREAMING_TEXT,
  );
  const liveSteps =
    liveReasoningText !== null && props.streamingThoughtItemId !== undefined
      ? formatLiveThoughtSteps(liveReasoningText, props.streamingThoughtItemId, props.shimmer)
      : null;
  const thoughtSteps = liveSteps?.thoughtSteps ?? props.thoughtSteps;
  const hiddenThoughtSteps =
    liveSteps?.thoughtSteps !== undefined
      ? liveSteps.hiddenThoughtSteps
      : (props.hiddenThoughtSteps ?? 0);
  const thought =
    liveSteps?.thoughtSteps?.at(-1)?.text ??
    (liveReasoningText !== null
      ? formatLiveThoughtPreview(liveReasoningText) || props.thought
      : props.thought);
  const toolIcon = props.toolIcon ?? serverIcon;
  const showThoughtRail = !props.expanded && thoughtSteps !== undefined && thoughtSteps.length > 0;
  const statusLabel = props.hasFailure
    ? gt`${{ preview: props.summary }}, tool call failed`
    : props.summary;
  const accessibilityLabel =
    showThoughtRail && thought ? `${statusLabel}: ${thought}` : statusLabel;
  const icon =
    props.summaryToolIcon ??
    (props.toolSurface
      ? workRowSymbolName(props.toolSurface)
      : toolGroupSummarySymbolName(props.summaryKind));

  return (
    <WorkLogBlock layout="group-header">
      <View className="flex-row items-center">
        <View className="min-w-0 flex-1">
          <WorkLogPressable
            accessibilityRole="button"
            accessibilityState={{ expanded: props.expanded }}
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={
              props.expanded
                ? gt`${plural(
                    { count: props.hiddenCount },
                    {
                      one: part`Double tap to hide ${{ count: props.hiddenCount }} tool call.`,
                      other: part`Double tap to hide ${{ count: props.hiddenCount }} tool calls.`,
                    },
                  )}`
                : gt`${plural(
                    { count: props.hiddenCount },
                    {
                      one: part`Double tap to show ${{ count: props.hiddenCount }} tool call.`,
                      other: part`Double tap to show ${{ count: props.hiddenCount }} tool calls.`,
                    },
                  )}`
            }
            onPress={() => {
              void Haptics.selectionAsync();
              props.onToggle();
            }}
            rowSizing={props.rowSizing}
          >
            {props.shimmer ? (
              <ShimmeringWorkContent
                environmentId={props.environmentId}
                icon={icon}
                iconSubtleColor={props.iconSubtleColor}
                label={props.summary}
                showIcon
                themeAppearance={props.themeAppearance}
                toolIcon={toolIcon}
              />
            ) : (
              <>
                <WorkLogIconSlot>
                  <ToolActivityIconView
                    environmentId={props.environmentId}
                    icon={toolIcon}
                    fallback={icon}
                    fallbackColor={props.iconSubtleColor}
                    themeAppearance={props.themeAppearance}
                  />
                </WorkLogIconSlot>
                <WorkLogLabel>{props.summary}</WorkLogLabel>
              </>
            )}
            <ThreadDisclosureChevron
              expanded={props.expanded}
              collapsedDirection="down"
              size={11}
              tintColor={props.iconSubtleColor}
            />
          </WorkLogPressable>
        </View>
      </View>
      {showThoughtRail ? (
        <LiveThoughtStepsRail
          steps={thoughtSteps!}
          hiddenThoughtSteps={hiddenThoughtSteps}
          reducedMotion={reducedMotion}
          rowSizing={props.rowSizing}
          onToggle={props.onToggle}
        />
      ) : null}
    </WorkLogBlock>
  );
}

function ExitingThoughtGhost(props: { readonly text: string; readonly topOffset: number }) {
  const opacity = useSharedValue(0.45);
  const translateY = useSharedValue(props.topOffset);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- drives one-shot out-of-flow exit ghost animation on mount
  useEffect(() => {
    opacity.set(withTiming(0, { duration: 180, easing: LIVE_STEP_EXIT_EASING }));
    translateY.set(
      withTiming(props.topOffset - 6, { duration: 180, easing: LIVE_STEP_EXIT_EASING }),
    );
  }, [opacity, props.topOffset, translateY]);

  const style = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateY: translateY.value }],
  }));

  return (
    <Animated.View
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="absolute inset-x-0 top-0"
      style={style}
    >
      <Text
        selectable={false}
        numberOfLines={1}
        ellipsizeMode="tail"
        className="text-[13px] leading-[22px] text-foreground-muted"
      >
        {props.text}
      </Text>
    </Animated.View>
  );
}

function LiveThoughtStepsRail(props: {
  readonly steps: ReadonlyArray<LiveThoughtStep>;
  readonly hiddenThoughtSteps: number;
  readonly reducedMotion: boolean;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { steps, hiddenThoughtSteps, reducedMotion, rowSizing } = props;
  const isScaledFont = rowSizing.fixedRowHeight === undefined;
  const railKey = steps[0]?.key.split(":thought:")[0] ?? "";
  const alreadyRevealed = revealedMobileLiveRails.has(railKey);
  const stepsSignature = steps.map((step) => step.key).join("\0");
  const startOpen = reducedMotion || alreadyRevealed;
  const railOpacity = useSharedValue(startOpen ? 1 : 0);
  const railTranslateY = useSharedValue(startOpen ? 0 : -4);
  const glideY = useSharedValue(0);
  const prevSnapshotRef = useRef<{
    readonly signature: string;
    readonly steps: ReadonlyArray<LiveThoughtStep>;
    readonly hiddenCount: number;
  } | null>(null);
  const ghostTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [ghost, setGhost] = useState<{
    readonly id: string;
    readonly text: string;
    readonly topOffset: number;
  } | null>(null);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- compositor-only fade and slide reveal without fixed-pixel height clipping
  useEffect(() => {
    markMobileRevealed(revealedMobileLiveRails, railKey);
    if (reducedMotion || isScaledFont) {
      railOpacity.set(1);
      railTranslateY.set(0);
      return;
    }
    railOpacity.set(
      withTiming(1, {
        duration: 200,
        easing: LIVE_STEP_EXIT_EASING,
      }),
    );
    railTranslateY.set(
      withTiming(0, {
        duration: 220,
        easing: LIVE_STEP_GLIDE_EASING,
      }),
    );
  }, [isScaledFont, railKey, railOpacity, railTranslateY, reducedMotion]);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- triggers out-of-flow eviction ghost + GPU translateY glide gated on step-key changes
  useLayoutEffect(() => {
    const prev = prevSnapshotRef.current;
    if (reducedMotion) {
      if (ghostTimerRef.current !== null) {
        clearTimeout(ghostTimerRef.current);
        ghostTimerRef.current = null;
      }
      glideY.set(0);
      prevSnapshotRef.current = {
        signature: stepsSignature,
        steps,
        hiddenCount: hiddenThoughtSteps,
      };
      return;
    }
    if (prev !== null && prev.signature === stepsSignature) {
      prevSnapshotRef.current = {
        signature: stepsSignature,
        steps,
        hiddenCount: hiddenThoughtSteps,
      };
      return;
    }
    if (prev !== null) {
      const nextKeys = new Set(steps.map((s) => s.key));
      const prevKeys = new Set(prev.steps.map((s) => s.key));
      const hasSurvivor = steps.some((s) => prevKeys.has(s.key));
      const evicted = prev.steps.filter((s) => !nextKeys.has(s.key));
      if (hasSurvivor && evicted.length > 0) {
        const topEvicted = evicted[0]!;
        const earlierShift =
          !isScaledFont && prev.hiddenCount === 0 && hiddenThoughtSteps > 0
            ? LIVE_STEP_EARLIER_HEIGHT
            : 0;
        const glideDelta = evicted.length * LIVE_STEP_OLDER_SLOT_HEIGHT - earlierShift;
        const ghostId = `${topEvicted.key}:${Date.now()}`;
        setGhost({ id: ghostId, text: topEvicted.text, topOffset: -earlierShift });
        if (Math.abs(glideDelta) > 0.5) {
          glideY.set(glideY.value + glideDelta);
          glideY.set(withTiming(0, { duration: 280, easing: LIVE_STEP_GLIDE_EASING }));
        }
        if (ghostTimerRef.current !== null) {
          clearTimeout(ghostTimerRef.current);
        }
        ghostTimerRef.current = setTimeout(() => {
          ghostTimerRef.current = null;
          setGhost((cur) => (cur?.id === ghostId ? null : cur));
        }, 210);
      }
    }
    prevSnapshotRef.current = {
      signature: stepsSignature,
      steps,
      hiddenCount: hiddenThoughtSteps,
    };
  }, [glideY, hiddenThoughtSteps, isScaledFont, reducedMotion, steps, stepsSignature]);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- clears pending ghost removal timer on unmount
  useEffect(
    () => () => {
      if (ghostTimerRef.current !== null) {
        clearTimeout(ghostTimerRef.current);
        ghostTimerRef.current = null;
      }
    },
    [],
  );

  const shellStyle = useAnimatedStyle(() => ({
    opacity: railOpacity.value,
    transform: [{ translateY: railTranslateY.value }],
  }));

  const stackStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: glideY.value }],
  }));

  return (
    <Animated.View style={shellStyle}>
      <Pressable
        accessible={false}
        onPress={() => {
          void Haptics.selectionAsync();
          props.onToggle();
        }}
        className="ml-3.5 mt-0.5 mb-1.5 border-l border-border pl-4"
      >
        {hiddenThoughtSteps > 0 ? (
          <Text
            selectable={false}
            numberOfLines={1}
            className="mb-1 text-xs leading-[18px] text-foreground-muted tabular-nums"
            style={{ opacity: 0.8 }}
          >
            {gt`${plural(
              { count: hiddenThoughtSteps },
              {
                one: part`${{ count: hiddenThoughtSteps }} earlier step`,
                other: part`${{ count: hiddenThoughtSteps }} earlier steps`,
              },
            )}`}
          </Text>
        ) : null}
        <View className="relative overflow-hidden">
          {!reducedMotion && ghost ? (
            <ExitingThoughtGhost key={ghost.id} text={ghost.text} topOffset={ghost.topOffset} />
          ) : null}
          <Animated.View className="gap-1" style={stackStyle}>
            {steps.map((step, index) => {
              const isLast = index === steps.length - 1;
              const isOldestOfThree = steps.length >= 3 && index === 0;
              return (
                <Animated.View
                  key={step.key}
                  entering={reducedMotion ? undefined : liveStepEntering}
                >
                  <Text
                    selectable={false}
                    numberOfLines={isLast ? 2 : 1}
                    ellipsizeMode="tail"
                    className={cn(
                      "text-[13px] leading-[22px]",
                      isLast ? "text-foreground" : "text-foreground-muted",
                    )}
                    style={{ opacity: isLast ? 1 : isOldestOfThree ? 0.78 : 0.9 }}
                  >
                    {step.text}
                  </Text>
                </Animated.View>
              );
            })}
          </Animated.View>
        </View>
      </Pressable>
    </Animated.View>
  );
}

export function ThreadThinkingRow(props: {
  readonly detailRef?: ScopedThreadRef | null | undefined;
  readonly rowSizing: ReturnType<typeof deriveThreadWorkLogSizing>;
  readonly iconSubtleColor: ColorValue;
  readonly label?: string;
  /** Replaces "Thinking" while the provider has not started a turn. */
  readonly providerStartingLabel?: string | undefined;
  /** The starting provider, whose logo replaces the thinking icon. */
  readonly providerStartingDriver?: string | undefined;
  readonly streamingSource?: ThreadFeedStreamingTextSource | undefined;
}) {
  const gt = useGT();
  const liveText = useAtomValue(
    props.detailRef != null && props.streamingSource !== undefined
      ? props.streamingSource.type === "reasoning"
        ? environmentThreadDetails.reasoningTextAtom(props.detailRef, props.streamingSource.itemId)
        : environmentThreadDetails.assistantMessageTextAtom(
            props.detailRef,
            props.streamingSource.itemId,
          )
      : NO_STREAMING_TEXT,
  );
  const liveLabel = liveText !== null ? formatLiveThoughtPreview(liveText) || undefined : undefined;
  const label = props.providerStartingLabel ?? liveLabel ?? props.label ?? gt`Thinking`;
  const driver = props.providerStartingDriver;
  return (
    <View
      accessible
      accessibilityLabel={label}
      className="-mx-1 min-h-8 flex-row items-center px-1.5 py-0"
      style={{ minHeight: props.rowSizing.estimatedRowHeight }}
    >
      <ShimmeringWorkContent
        icon="brain"
        iconNode={
          driver === undefined ? undefined : (
            <View style={{ opacity: 0.7 }}>
              <ProviderIcon provider={driver} size={14} />
            </View>
          )
        }
        iconSubtleColor={props.iconSubtleColor}
        label={label}
        showIcon
      />
    </View>
  );
}

function ToolActivityIconView(props: {
  readonly environmentId: EnvironmentId;
  readonly icon?: ToolActivityIcon;
  readonly fallback: WorkContentIcon;
  readonly fallbackColor: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  if (!props.icon) {
    return <WorkLogIcon icon={props.fallback} color={props.fallbackColor} />;
  }
  if (props.icon._tag === "website") {
    const source = toolActivityFaviconUrl(props.icon, props.themeAppearance, 32);
    return source ? (
      <ToolActivityImage
        key={source}
        source={source}
        fallback={props.fallback}
        color={props.fallbackColor}
        themeAppearance={props.themeAppearance}
      />
    ) : (
      <WorkLogIcon icon={props.fallback} color={props.fallbackColor} />
    );
  }
  if (props.icon._tag === "themed-logo") {
    const source =
      props.themeAppearance === "dark"
        ? (props.icon.logoUrlDark ?? props.icon.logoUrl)
        : props.icon.logoUrl;
    return (
      <ToolActivityImage
        key={source}
        source={source}
        fallback={props.fallback}
        color={props.fallbackColor}
        themeAppearance={props.themeAppearance}
      />
    );
  }
  return (
    <NativeAppToolActivityIcon
      environmentId={props.environmentId}
      app={props.icon.app}
      fallback={props.fallback}
      color={props.fallbackColor}
      themeAppearance={props.themeAppearance}
    />
  );
}

function NativeAppToolActivityIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly app: Extract<ToolActivityIcon, { readonly _tag: "native-app" }>["app"];
  readonly fallback: WorkContentIcon;
  readonly color: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  const source = useAssetUrl(props.environmentId, {
    _tag: "native-app-icon",
    app: props.app,
  });
  return source ? (
    <ToolActivityImage
      key={source}
      source={source}
      fallback={props.fallback}
      color={props.color}
      themeAppearance={props.themeAppearance}
    />
  ) : (
    <WorkLogIcon icon={props.fallback} color={props.color} />
  );
}

function ToolActivityImage(props: {
  readonly source: string;
  readonly fallback: WorkContentIcon;
  readonly color: ColorValue;
  readonly themeAppearance: "light" | "dark";
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <View className="h-4 w-4 items-center justify-center overflow-hidden rounded-[3px] bg-screen">
      {!loaded || failed ? <WorkLogIcon icon={props.fallback} color={props.color} /> : null}
      {!failed ? (
        <View
          style={[
            StyleSheet.absoluteFill,
            props.themeAppearance === "light" ? { filter: [{ brightness: 0.7 }] } : undefined,
          ]}
        >
          <Image
            source={props.source}
            cachePolicy="memory-disk"
            contentFit="contain"
            style={[
              StyleSheet.absoluteFill,
              { opacity: loaded ? (props.themeAppearance === "dark" ? 0.7 : 1) : 0 },
            ]}
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
          />
        </View>
      ) : null}
    </View>
  );
}

function toolGroupSummarySymbolName(kind: ToolGroupSummaryKind): AppSymbolName {
  switch (kind) {
    case "pull-request":
    case "link-pr":
    case "unlink-pr":
    case "list-prs":
    case "watch-pr":
    case "unwatch-pr":
      return PullRequestGlyph.pullRequest;
    case "read":
      return { ios: "eye", android: "visibility" };
    case "edit":
      return { ios: "square.and.pencil", android: "edit" };
    case "thread-create":
      return { ios: "bubble.left", android: "chat" };
    case "command":
      return { ios: "terminal", android: "terminal" };
    case "device":
      return { ios: "iphone", android: "smartphone" };
    case "browser":
    case "search":
      return { ios: "globe", android: "public" };
    case "file-search":
    case "code-search":
      return "magnifyingglass";
    case "other":
      return { ios: "wrench", android: "build" };
    case "reasoning":
      return { ios: "brain", android: "psychology" };
    case "agent-tool":
      return "robot";
    case "tone-tool":
      return { ios: "bolt", android: "bolt" };
    case "dynamic-tool":
    case "update":
    case "mixed":
      return { ios: "hammer", android: "construction" };
  }
}
