import { T, useGT, useMessages } from "gt-react";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { useLegendListRef } from "~/hooks/useLegendListRef";
import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type ProjectId,
  type ProviderInstanceId,
  type EnvironmentId,
  type ProviderDriverKind,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
  type ThreadAccountRouting,
  MODEL_PICKER_JUMP_KEYBINDING_COMMANDS,
} from "@onicode/contracts";
import { resolveSelectableModel } from "@onicode/shared/model";
import { useAtomValue } from "@effect/atom-react";
import {
  formatProviderUpdateRequiredNotice,
  providerUpdateChannelLags,
} from "@onicode/client-runtime/providerUpdateRequiredModels";
import { groupModelsBySubProvider } from "@onicode/client-runtime/providerSubProviders";
import { useNavigate } from "@tanstack/react-router";
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import {
  memo,
  useState,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronRightIcon } from "~/icons";
import { ModelListRow, ModelPickerRowItem } from "./ModelListRow";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import { getProviderStatusMessage, hasProviderSetup } from "./ProviderStatusBanner";
import {
  modelPickerFavoriteKey,
  modelPickerLegacySectionKey,
  modelPickerModelKey,
  modelPickerRecentKey,
  modelPickerSubProviderSectionKey,
  parseModelPickerLegacySectionKey,
  parseModelPickerModelKey,
} from "./modelPickerKeys";
import { ModelPickerProviderTabs, type ModelPickerTab } from "./ModelPickerProviderTabs";
import {
  ModelPickerAccountAccordion,
  type AccountChoiceValue,
} from "./ModelPickerAccountAccordion";
import {
  buildModelPickerPoolIndex,
  hasAutoEligibleModelSupport,
  hasEligibleAutoMember,
  resolveAutoPoolTargetInstanceId,
  resolvePoolTargetInstanceId,
  type ModelPickerRailItem,
} from "./modelPickerPools";
import { useNowMinute } from "../../hooks/useNowMinute";
import { readRecentModels, recentModelsToShow, rememberRecentModel } from "./modelPickerRecents";
import { rankModelPickerSearch } from "@onicode/client-runtime/model-search";
import { Combobox, ComboboxEmpty, ComboboxListVirtualized } from "../ui/combobox";
import { ModelEsque } from "./providerIconUtils";
import { isCommandPaletteOpen } from "../../commandPaletteBus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { registerModelPickerContent } from "../../modelPickerVisibility";
import { primaryServerKeybindingsAtom } from "../../state/server";
import {
  modelPickerJumpCommandForIndex,
  modelPickerJumpIndexFromCommand,
  resolveShortcutCommand,
  shortcutLabelForCommand,
} from "../../keybindings";
import {
  useEnvironmentModelPreferences,
  useToggleEnvironmentModelFavorite,
} from "~/hooks/useSettings";
import { announce } from "~/lib/announce";
import { cn } from "~/lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { InlineButton } from "../ui/button";
import {
  isProviderInstancePickerReady,
  isProviderInstancePickerVisible,
  resolveProviderInstanceInitials,
  shouldShowInstanceBadge,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { providerModelKey, sortProviderModelItems } from "../../modelOrdering";
import { modelPickerOptionsForInstance } from "./ProviderModelPicker.logic";
import { isImeKeyDown } from "../../lib/imeKeyDown";

type ModelPickerItem = {
  slug: string;
  name: string;
  shortName?: string;
  subProvider?: string;
  badge?: "new";
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  instanceDisplayName: string;
  instanceAccentColor?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  continuationGroupKey?: string | undefined;
  isLegacy?: boolean | undefined;
  isUnavailable?: boolean | undefined;
  poolDisabledReason?: string | undefined;
};

export function resolveModelPickerSelectedModel(input: {
  driverKind: ProviderDriverKind | undefined;
  model: string;
  options: ReadonlyArray<ModelEsque>;
}) {
  if (input.driverKind === "antigravity" && input.model === ANTIGRAVITY_DEFAULT_MODEL) {
    const availableModels = input.options.filter(
      (option) => option.slug !== ANTIGRAVITY_DEFAULT_MODEL && !option.isUnavailable,
    );
    return (
      availableModels.find((option) => option.aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL)) ??
      availableModels.find((option) => option.isDefault)
    );
  }
  return input.options.find((option) => option.slug === input.model);
}

function shouldOfferModelPickerSetup(
  entry: ProviderInstanceEntry,
  options: ReadonlyArray<ModelEsque>,
): boolean {
  return (
    entry.enabled &&
    entry.status !== "disabled" &&
    hasProviderSetup(entry.snapshot) &&
    (!isProviderInstancePickerReady(entry) ||
      !entry.installed ||
      entry.snapshot.auth.status === "unauthenticated" ||
      !options.some((option) => !option.isUnavailable))
  );
}

const EMPTY_MODEL_JUMP_LABELS = new Map<string, string>();
const ROW_PX = 28;
const RULE_PX = 9;
const NOTICE_ESTIMATED_PX = 56;
const LIST_MAX_PX = 272;
const LIST_PADDING_PX = 8;
const WIDE_LIST_GROWS = "min-[45rem]:grow";
const FAVORITES_SECTION_KEY = "section:favorites";
const RECENT_SECTION_KEY = "section:recent";

type ListRow =
  | {
      kind: "header";
      key: string;
      label: string;
      /** A provider this thread cannot switch to. */
      lockedOut: boolean;
    }
  /** The line between two sections. Its own row, so a header that sticks leaves it behind. */
  | { kind: "rule"; key: string }
  | {
      kind: "model";
      key: string;
      model: ModelPickerItem;
      inFavorites: boolean;
      /** Listed under its backend's row, which already names it. */
      underSubProvider?: true;
    }
  | { kind: "legacy"; key: string; expanded: boolean }
  /** A backend a provider's models run on, such as one of fx's. Folds its models. */
  | {
      kind: "subProvider";
      key: string;
      name: string;
      unavailableReason: string | undefined;
      count: number;
      expanded: boolean;
    }
  /** Why a provider lists no models, with the way to set it up when there is one. */
  | { kind: "status"; key: string; entry: ProviderInstanceEntry; action: string | null }
  | { kind: "notice"; key: string; notice: string; canUpdateInSettings: boolean };

function isHighlightableRow(row: ListRow): boolean {
  return (
    row.kind === "model" ||
    row.kind === "legacy" ||
    (row.kind === "subProvider" && row.unavailableReason === undefined)
  );
}

/** Null for rows that size to their text. */
function fixedRowHeight(row: ListRow): number | null {
  if (
    row.kind === "status" ||
    row.kind === "notice" ||
    (row.kind === "subProvider" && row.unavailableReason !== undefined)
  ) {
    return null;
  }
  return row.kind === "rule" ? RULE_PX : ROW_PX;
}

function modelJumpLabelsByKey(
  modelKeys: ReadonlyArray<string>,
  keybindings: ResolvedKeybindingsConfig,
  terminalOpen: boolean,
): ReadonlyMap<string, string> {
  const shortcutLabelOptions = {
    platform: navigator.platform,
    context: { terminalFocus: false, terminalOpen, modelPickerOpen: true },
  };
  const mapping = new Map<string, string>();
  for (const [index, modelKey] of modelKeys.entries()) {
    const command = modelPickerJumpCommandForIndex(index);
    const label = command && shortcutLabelForCommand(keybindings, command, shortcutLabelOptions);
    if (label) {
      mapping.set(modelKey, label);
    }
  }
  return mapping.size > 0 ? mapping : EMPTY_MODEL_JUMP_LABELS;
}

/** Names a section. Each row carries its provider's logo, so the header is text alone. */
function SectionHeader(props: { row: Extract<ListRow, { kind: "header" }> }) {
  const gt = useGT();
  const { lockedOut } = props.row;
  const header = (
    <div
      className={cn(
        "flex h-7 items-end bg-popover px-2 pb-1 text-xs font-medium text-muted-foreground",
        lockedOut && "opacity-50",
      )}
    >
      <span className="min-w-0 truncate">{props.row.label}</span>
    </div>
  );
  if (!lockedOut) return header;
  return (
    <SharedTooltipTrigger
      render={header}
      side="left"
      align="center"
      label={gt`${{ provider: props.row.label }} is unavailable in this thread. Start a new thread to switch providers.`}
    />
  );
}

function ProviderStatusRow(props: {
  entry: ProviderInstanceEntry;
  action: string | null;
  onRequestClose: (() => void) | undefined;
  onOpenProviderSetup: ((instanceId: ProviderInstanceId) => void) | undefined;
}) {
  const messages = useMessages();
  return (
    <div className="px-2 py-1.5 text-xs leading-snug">
      <p className="line-clamp-3 text-muted-foreground">
        {getProviderStatusMessage(props.entry.snapshot, messages)}
      </p>
      {props.action ? (
        <InlineButton
          className="mt-1"
          onClick={() => {
            props.onRequestClose?.();
            props.onOpenProviderSetup?.(props.entry.instanceId);
          }}
        >
          {props.action}
        </InlineButton>
      ) : null}
    </div>
  );
}

/** Keeps one listed provider's project models fresh while the picker is open. */
function ProviderWorkspaceModels(props: {
  environmentId: EnvironmentId | null;
  gitCwd: string | null;
  instanceId: ProviderInstanceId;
}) {
  useProviderWorkspaceSnapshotRefresh(props);
  return null;
}

function UpdateRequiredNotice(props: {
  notice: string;
  // False when the provider's own update cannot unlock any model the notice names.
  canUpdateInSettings: boolean;
  onRequestClose: (() => void) | undefined;
  className?: string;
}) {
  const navigate = useNavigate();
  return (
    <p className={cn("px-2 py-1.5 text-xs leading-snug text-muted-foreground", props.className)}>
      {props.notice}
      {props.canUpdateInSettings ? (
        <>
          {" "}
          <InlineButton
            onClick={() => {
              props.onRequestClose?.();
              void navigate({ to: "/settings/providers" });
            }}
          >
            <T>Provider settings</T>
          </InlineButton>
        </>
      ) : null}
    </p>
  );
}

function ModelPickerList({
  listRef,
  rows,
  height,
  stickyHeaderIndices,
  initialScrollIndex,
  extraData,
  renderItem,
  fillsColumn,
}: {
  listRef: RefObject<LegendListRef | null>;
  rows: ReadonlyArray<ListRow>;
  height: number | undefined;
  /** Beside a taller options column, the list grows to that column's height. */
  fillsColumn: boolean;
  stickyHeaderIndices: number[] | undefined;
  initialScrollIndex: number | undefined;
  extraData: unknown;
  renderItem: (props: { item: ListRow; index: number }) => ReactNode;
}) {
  const gt = useGT();
  const [showBottomScrollFade, setShowBottomScrollFade] = useState(false);
  const [showTopScrollFade, setShowTopScrollFade] = useState(false);
  const updateScrollFades = () => {
    const metrics = listRef.current?.getState();
    if (!metrics) return;
    // A sticky header already marks the top edge.
    setShowTopScrollFade(!metrics.isAtStart && stickyHeaderIndices === undefined);
    setShowBottomScrollFade(!metrics.isAtEnd);
  };
  const scrollRef = useLegendListRef(listRef, updateScrollFades);

  return (
    <div
      className={cn(
        "relative overflow-hidden",
        // Three rows stay in view when the options under the list take the popup's height.
        rows.length === 0
          ? "h-0"
          : height === undefined
            ? "min-h-0 flex-1"
            : cn("min-h-23 shrink", fillsColumn && WIDE_LIST_GROWS),
      )}
      style={height === undefined ? undefined : { flexBasis: height }}
    >
      {/* Out of flow, so the list takes the height the columns settle on. */}
      <ComboboxListVirtualized className="absolute inset-0" aria-label={gt`Models`}>
        <LegendList<ListRow>
          ref={scrollRef}
          data={rows}
          extraData={extraData}
          keyExtractor={(row) => row.key}
          renderItem={renderItem}
          getItemType={(row) => row.kind}
          getFixedItemSize={(row) => fixedRowHeight(row) ?? undefined}
          estimatedItemSize={ROW_PX}
          drawDistance={480}
          recycleItems
          {...(stickyHeaderIndices ? { stickyHeaderIndices } : {})}
          {...(initialScrollIndex !== undefined
            ? { initialScrollIndex: { index: initialScrollIndex, viewPosition: 0.5 } }
            : {})}
          onLayout={updateScrollFades}
          onScroll={updateScrollFades}
          onReady={updateScrollFades}
          className={cn(
            "h-full overflow-x-hidden overscroll-y-contain [scrollbar-width:thin]",
            getVirtualizedScrollFadeClassName({
              top: showTopScrollFade,
              bottom: showBottomScrollFade,
            }),
          )}
        />
      </ComboboxListVirtualized>
    </div>
  );
}

// Capture gives picker shortcuts priority over the composer.
function WindowKeyDownListener({ onKeyDown }: { onKeyDown: (event: KeyboardEvent) => void }) {
  const view = useOwnerWindow();
  const handleKeyDown = useEffectEvent(onKeyDown);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- subscribes a capture-phase window keydown listener for the picker's lifetime
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDown(event);
    view.addEventListener("keydown", listener, true);
    return () => {
      view.removeEventListener("keydown", listener, true);
    };
  }, [view]);
  return null;
}

export const ModelPickerContent = memo(function ModelPickerContent(props: {
  environmentId: EnvironmentId | null;
  /** Keeps the selected provider's catalog fresh for this directory. */
  workspaceCwd?: string | null;
  activeInstanceId: ProviderInstanceId;
  model: string;
  selectedModels?: ReadonlyArray<{ instanceId: ProviderInstanceId; model: string }>;
  onToggleModel?: (instanceId: ProviderInstanceId, model: string) => void;
  lockedProvider: ProviderDriverKind | null;
  lockedContinuationGroupKey?: string | null;
  instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  settings?: Pick<ServerSettings, "providerPools" | "projectSettingsOverrides"> | undefined;
  projectId?: ProjectId | null | undefined;
  accountRouting?: ThreadAccountRouting | null | undefined;
  onAccountRoutingChange?:
    | ((
        routing: ThreadAccountRouting | null,
        instanceId: ProviderInstanceId,
        model?: string,
      ) => void)
    | undefined;
  keybindings?: ResolvedKeybindingsConfig;
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  terminalOpen: boolean;
  onRequestClose?: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  getModelDisabledReason?: (instanceId: ProviderInstanceId, model: string) => string | null;
  /** A quiet label after a model's name: the level a pick of it starts at. */
  getModelLevel?: (instanceId: ProviderInstanceId, model: string) => string | null;
  onInstanceModelChange: (
    instanceId: ProviderInstanceId,
    model: string,
    accountRouting?: ThreadAccountRouting | null,
  ) => void;
  /** The owning popup moves focus here when it opens (its `initialFocus`). */
  searchInputRef: RefObject<HTMLInputElement | null>;
  /**
   * The selected model's options and what else the popup sets: a column beside the list in a
   * wide window, a section under it in a narrow one.
   */
  side?: ReactNode;
  /** Anchored at the bottom of `side` below any inline pool account accordion. */
  sideFooter?: ReactNode;
  /** Right at the end of the search text moves into the effort section. */
  onFocusEffort?: () => void;
  /** Closes the list. */
  listFooter?: ReactNode;
  onAddProvider?: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const {
    searchInputRef,
    keybindings: providedKeybindings,
    modelOptionsByInstance,
    instanceEntries,
    getModelDisabledReason,
    onInstanceModelChange,
    onToggleModel,
    onRequestClose,
    onOpenProviderSetup,
  } = props;
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTab, setSelectedTab] = useState<ModelPickerTab>("all");
  const [stripChoiceByPoolId, setStripChoiceByPoolId] = useState<
    ReadonlyMap<string, AccountChoiceValue>
  >(() => new Map());
  const [highlightedModelSlug, setHighlightedModelSlug] = useState<string | undefined>(undefined);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const modelListRef = useRef<LegendListRef | null>(null);
  const pickerContentRef = useRef<HTMLDivElement>(null);
  const view = useOwnerWindow();
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- publishes this picker's mount to global keydown handlers
  useLayoutEffect(() => registerModelPickerContent(view.document), [view]);
  const highlightedModelKeyRef = useRef<string | null>(null);
  const sectionCursorRef = useRef(-1);
  const pendingHighlightRef = useRef<MutationObserver | null>(null);
  const { favorites } = useEnvironmentModelPreferences(props.environmentId);
  const activeEntry = props.instanceEntries.find(
    (entry) => entry.instanceId === props.activeInstanceId,
  );
  const activeModel = resolveModelPickerSelectedModel({
    driverKind: activeEntry?.driverKind,
    model: props.model,
    options: modelOptionsByInstance.get(props.activeInstanceId) ?? [],
  });
  const activeModelSlug =
    activeModel?.slug ?? (props.model === ANTIGRAVITY_DEFAULT_MODEL ? "" : props.model);
  const selectedModelKeys = props.selectedModels?.map((selection) => {
    const entry = instanceEntries.find((entry) => entry.instanceId === selection.instanceId);
    const model = resolveModelPickerSelectedModel({
      driverKind: entry?.driverKind,
      model: selection.model,
      options: modelOptionsByInstance.get(selection.instanceId) ?? [],
    });
    return modelPickerModelKey(selection.instanceId, model?.slug ?? selection.model);
  });
  const { scanning: workspaceModelsScanning } = useProviderWorkspaceSnapshotRefresh({
    environmentId: props.environmentId,
    gitCwd: props.workspaceCwd ?? null,
    instanceId: props.activeInstanceId,
  });
  const poolIndex = buildModelPickerPoolIndex({
    instanceEntries,
    settings: props.settings,
    projectId: props.projectId,
  });
  const toggleFavorite = useToggleEnvironmentModelFavorite(props.environmentId);
  const favoritesSet = new Set(favorites.map((fav) => providerModelKey(fav.provider, fav.model)));
  const isFavorite = (model: { instanceId: ProviderInstanceId; slug: string }) => {
    if (favoritesSet.has(providerModelKey(model.instanceId, model.slug))) return true;
    const poolItem = poolIndex.poolItemByInstanceId.get(model.instanceId);
    if (!poolItem) return false;
    return poolItem.members.some((member) =>
      favoritesSet.has(providerModelKey(member.instanceId, model.slug)),
    );
  };
  const togglePoolAwareFavorite = (instanceId: ProviderInstanceId, slug: string) => {
    const poolItem = poolIndex.poolItemByInstanceId.get(instanceId);
    if (!poolItem) {
      toggleFavorite(instanceId, slug);
      return;
    }
    const matchingMembers = poolItem.members.filter((member) =>
      favoritesSet.has(providerModelKey(member.instanceId, slug)),
    );
    if (matchingMembers.length > 0) {
      for (const member of matchingMembers) {
        toggleFavorite(member.instanceId, slug);
      }
      return;
    }
    toggleFavorite(instanceId, slug);
  };
  const [expandedLegacyInstances, setExpandedLegacyInstances] = useState(
    () =>
      new Set<ProviderInstanceId>(
        activeModel?.isLegacy &&
          !favoritesSet.has(providerModelKey(props.activeInstanceId, activeModelSlug))
          ? [props.activeInstanceId]
          : [],
      ),
  );
  // The thread's backend opens expanded, so its models show without a click.
  const [expandedSubProviderKeys, setExpandedSubProviderKeys] = useState(
    () =>
      new Set<string>(
        activeModel?.subProvider
          ? [modelPickerSubProviderSectionKey(props.activeInstanceId, activeModel.subProvider)]
          : [],
      ),
  );
  const serverKeybindings = useAtomValue(primaryServerKeybindingsAtom);
  const keybindings = providedKeybindings ?? serverKeybindings;
  const [searchHeight, setSearchHeight] = useState(0);
  // As they were when the picker opened: a pick in a picker that stays open must not move the
  // rows under the pointer.
  const [opened] = useState(() => ({
    recents: readRecentModels(props.environmentId),
    active: activeModelSlug ? { instanceId: props.activeInstanceId, slug: activeModelSlug } : null,
  }));

  const toggleLegacySection = (instanceId: ProviderInstanceId) => {
    setExpandedLegacyInstances((expanded) => {
      const next = new Set(expanded);
      if (next.has(instanceId)) {
        next.delete(instanceId);
      } else {
        next.add(instanceId);
      }
      return next;
    });
  };

  const toggleSubProviderSection = (key: string) => {
    setExpandedSubProviderKeys((expanded) => {
      const next = new Set(expanded);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const modelJumpShortcutContext = {
    terminalFocus: false,
    terminalOpen: props.terminalOpen,
    modelPickerOpen: true,
  } as const;
  const lockedProvider = props.lockedProvider;
  const lockedContinuationGroupKey = props.lockedContinuationGroupKey;
  const canOpenProviderSetup = onOpenProviderSetup !== undefined;

  const entryByInstanceId = new Map(instanceEntries.map((entry) => [entry.instanceId, entry]));
  const matchesLockedProvider = (
    entry: Pick<ProviderInstanceEntry, "driverKind" | "continuationGroupKey">,
  ): boolean => {
    if (lockedProvider === null) return true;
    if (entry.driverKind !== lockedProvider) return false;
    if (!lockedContinuationGroupKey) return true;
    return entry.continuationGroupKey === lockedContinuationGroupKey;
  };
  const isEntryLockedOut = (entry: ProviderInstanceEntry) => !matchesLockedProvider(entry);

  const isPoolAutoActive = (
    poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>,
  ): boolean => {
    if (!props.onAccountRoutingChange || !hasEligibleAutoMember(poolItem, isEntryLockedOut)) {
      return false;
    }
    const stripChoice = stripChoiceByPoolId.get(poolItem.poolId);
    if (stripChoice === "auto") return true;
    if (stripChoice !== undefined) return false;
    if (props.accountRouting?.mode === "auto" && props.accountRouting.poolId === poolItem.poolId) {
      return true;
    }
    if (
      props.accountRouting?.mode === "pinned" &&
      props.accountRouting.poolId === poolItem.poolId
    ) {
      return false;
    }
    return poolItem.pool.mode !== "manual";
  };

  const effectiveAccountRoutingForInstance = (
    instanceId: ProviderInstanceId,
  ): ThreadAccountRouting | null | undefined => {
    if (!props.onAccountRoutingChange) return undefined;
    const poolItem = poolIndex.poolItemByInstanceId.get(instanceId);
    if (!poolItem) return null;
    if (isPoolAutoActive(poolItem)) {
      return { mode: "auto", poolId: poolItem.poolId };
    }
    return { mode: "pinned", poolId: poolItem.poolId };
  };

  const targetInstanceIdByPoolId = new Map<string, ProviderInstanceId>();
  for (const item of poolIndex.railItems) {
    if (item.kind !== "pool") continue;
    const poolContainsActive = item.members.some(
      (member) => member.instanceId === props.activeInstanceId,
    );
    targetInstanceIdByPoolId.set(
      item.poolId,
      resolvePoolTargetInstanceId({
        poolItem: item,
        stripChoice: stripChoiceByPoolId.get(item.poolId),
        activeInstanceId: props.activeInstanceId,
        accountRouting: props.accountRouting,
        model: poolContainsActive ? activeModelSlug || undefined : undefined,
        nowMs,
        isLockedOut: isEntryLockedOut,
      }),
    );
  }

  const activePoolItem = poolIndex.poolItemByInstanceId.get(props.activeInstanceId);
  const displayedActiveInstanceId =
    activePoolItem && isPoolAutoActive(activePoolItem)
      ? (targetInstanceIdByPoolId.get(activePoolItem.poolId) ?? props.activeInstanceId)
      : props.activeInstanceId;
  const displayedActiveModelKey = activeModelSlug
    ? modelPickerModelKey(displayedActiveInstanceId, activeModelSlug)
    : null;
  const effectiveSelectedModelKeySet = new Set(
    selectedModelKeys ?? (displayedActiveModelKey ? [displayedActiveModelKey] : []),
  );

  const flatModels = (() => {
    const out: ModelPickerItem[] = [];
    const seenKeys = new Set<string>();
    const appendInstanceModels = (
      entry: ProviderInstanceEntry,
      attributedTo: ProviderInstanceEntry,
      poolDisabledReason?: string | ((modelSlug: string) => string | undefined),
    ) => {
      const models = modelOptionsByInstance.get(entry.instanceId);
      if (!models) return;
      const options = modelPickerOptionsForInstance({
        entry,
        options: models,
        activeInstanceId: props.activeInstanceId,
        activeModel: activeModelSlug,
      });
      for (const model of options) {
        const key = modelPickerModelKey(attributedTo.instanceId, model.slug);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const disabledReason =
          typeof poolDisabledReason === "function"
            ? poolDisabledReason(model.slug)
            : poolDisabledReason;
        out.push({
          slug: model.slug,
          name: model.name,
          ...(model.shortName ? { shortName: model.shortName } : {}),
          ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          ...(model.badge ? { badge: model.badge } : {}),
          ...(model.isLegacy ? { isLegacy: true } : {}),
          ...(model.isUnavailable ? { isUnavailable: true } : {}),
          ...(disabledReason ? { poolDisabledReason: disabledReason } : {}),
          instanceId: attributedTo.instanceId,
          driverKind: attributedTo.driverKind,
          instanceDisplayName: attributedTo.displayName,
          ...(attributedTo.accentColor ? { instanceAccentColor: attributedTo.accentColor } : {}),
          ...(attributedTo.acpRegistryAgentId
            ? { acpRegistryAgentId: attributedTo.acpRegistryAgentId }
            : {}),
          ...(attributedTo.acpRegistryIconUrl
            ? { acpRegistryIconUrl: attributedTo.acpRegistryIconUrl }
            : {}),
          ...(attributedTo.continuationGroupKey
            ? { continuationGroupKey: attributedTo.continuationGroupKey }
            : {}),
        });
      }
    };

    const handledInstances = new Set<ProviderInstanceId>();
    for (const item of poolIndex.railItems) {
      if (item.kind === "instance") {
        handledInstances.add(item.entry.instanceId);
        appendInstanceModels(item.entry, item.entry);
        continue;
      }
      const targetId = targetInstanceIdByPoolId.get(item.poolId) ?? item.representative.instanceId;
      const targetEntry = entryByInstanceId.get(targetId) ?? item.representative;
      const autoMode = isPoolAutoActive(item);
      handledInstances.add(targetEntry.instanceId);
      appendInstanceModels(targetEntry, targetEntry);
      for (const member of item.members) {
        handledInstances.add(member.instanceId);
        if (member.instanceId === targetEntry.instanceId) continue;
        appendInstanceModels(
          member,
          targetEntry,
          autoMode
            ? (modelSlug) =>
                hasAutoEligibleModelSupport(item, modelSlug, isEntryLockedOut)
                  ? undefined
                  : gt`Unavailable in Auto mode`
            : gt`Unavailable on ${{ account: targetEntry.displayName }}`,
        );
      }
    }
    for (const [instanceId] of modelOptionsByInstance) {
      if (handledInstances.has(instanceId)) continue;
      const entry = entryByInstanceId.get(instanceId);
      if (!entry) continue;
      appendInstanceModels(entry, entry);
    }
    return out;
  })();
  const modelByKey = new Map(
    flatModels.map((model) => [modelPickerModelKey(model.instanceId, model.slug), model] as const),
  );

  const handleModelSelect = (
    modelSlug: string,
    instanceId: ProviderInstanceId,
    additive = false,
  ): string | null => {
    const item = modelByKey.get(modelPickerModelKey(instanceId, modelSlug));
    if (item?.poolDisabledReason || getModelDisabledReason?.(instanceId, modelSlug)) {
      return null;
    }
    const routing = effectiveAccountRoutingForInstance(instanceId);
    const poolForAuto =
      routing?.mode === "auto" ? poolIndex.poolItemByPoolId.get(routing.poolId) : undefined;
    const resolvedInstanceId =
      poolForAuto !== undefined
        ? (resolveAutoPoolTargetInstanceId({
            poolItem: poolForAuto,
            activeInstanceId: props.activeInstanceId,
            model: modelSlug,
            nowMs,
            isLockedOut: isEntryLockedOut,
            preserveCurrentWhenHealthy: true,
          }) ?? instanceId)
        : instanceId;
    const options =
      modelOptionsByInstance.get(resolvedInstanceId) ?? modelOptionsByInstance.get(instanceId);
    if (!options) {
      return null;
    }
    const targetId = modelOptionsByInstance.has(resolvedInstanceId)
      ? resolvedInstanceId
      : instanceId;
    const entry = instanceEntries.find((candidate) => candidate.instanceId === targetId);
    if (!entry) {
      return null;
    }
    const resolvedModel = resolveSelectableModel(entry.driverKind, modelSlug, options);
    if (!resolvedModel) return null;
    // Taking a model out of a multiple selection is not a pick.
    if (
      !additive ||
      !effectiveSelectedModelKeySet.has(modelPickerModelKey(targetId, resolvedModel))
    ) {
      rememberRecentModel(props.environmentId, { instanceId: targetId, slug: resolvedModel });
    }
    if (additive && onToggleModel) {
      onToggleModel(targetId, resolvedModel);
    } else {
      onInstanceModelChange(targetId, resolvedModel, routing);
    }
    return resolvedModel;
  };

  const isSearching = searchQuery.trim().length > 0;
  // Search spans every provider, so the column shows All while a query is typed.
  const tab: ModelPickerTab = isSearching ? "all" : selectedTab;
  const pickableModels =
    lockedProvider === null ? flatModels : flatModels.filter((m) => matchesLockedProvider(m));
  const instanceOrder = instanceEntries.map((entry) => entry.instanceId);
  const modelRow = (
    model: ModelPickerItem,
    pinned?: "favorite" | "recent",
  ): Extract<ListRow, { kind: "model" }> => ({
    kind: "model",
    key:
      pinned === "favorite"
        ? modelPickerFavoriteKey(model.instanceId, model.slug)
        : pinned === "recent"
          ? modelPickerRecentKey(model.instanceId, model.slug)
          : modelPickerModelKey(model.instanceId, model.slug),
    model,
    inFavorites: pinned === "favorite",
  });

  const favoriteModels = isSearching
    ? []
    : sortProviderModelItems(pickableModels.filter(isFavorite), {
        favoriteModelKeys: favoritesSet,
        groupFavorites: false,
        instanceOrder,
      });
  const mapRecentToPoolTarget = (recent: {
    readonly instanceId: ProviderInstanceId;
    readonly slug: string;
  }) => {
    const pool = poolIndex.poolItemByInstanceId.get(recent.instanceId);
    if (!pool) return recent;
    return {
      instanceId: targetInstanceIdByPoolId.get(pool.poolId) ?? recent.instanceId,
      slug: recent.slug,
    };
  };
  const recentPicks = isSearching
    ? []
    : recentModelsToShow({
        recents: opened.recents.map(mapRecentToPoolTarget),
        active: opened.active ? mapRecentToPoolTarget(opened.active) : null,
        models: pickableModels,
        isFavorite,
      });
  // One pick alone is the selected model, which its provider already lists. Decided once per
  // open: a star must not add or drop a section under the pointer.
  const [leadsWithPicks] = useState(() => favoriteModels.length + recentPicks.length >= 2);
  const recentModels = leadsWithPicks ? recentPicks : [];

  const buildRows = (forTab: ModelPickerTab, searching = isSearching): ListRow[] => {
    if (searching) {
      return rankModelPickerSearch(pickableModels, searchQuery, (model) => {
        const poolItem = poolIndex.poolItemByInstanceId.get(model.instanceId);
        const providerDisplayName = poolItem
          ? [poolItem.label, ...poolItem.members.map((member) => member.displayName)].join(" ")
          : model.instanceDisplayName;
        return {
          name: model.name,
          slug: model.slug,
          ...(model.shortName ? { shortName: model.shortName } : {}),
          ...(model.subProvider ? { subProvider: model.subProvider } : {}),
          driverKind: model.driverKind,
          providerDisplayName,
          isFavorite: isFavorite(model),
        };
      }).map((model) => modelRow(model));
    }
    const out: ListRow[] = [];
    const pushSection = (key: string, label: string, lockedOut: boolean, section: ListRow[]) => {
      // A provider's own tab names it already.
      if (forTab !== "all") {
        out.push(...section);
        return;
      }
      if (out.length > 0) out.push({ kind: "rule", key: `rule:${key}` });
      out.push({ kind: "header", key, label, lockedOut }, ...section);
    };
    if (forTab === "all" && favoriteModels.length > 0) {
      pushSection(
        FAVORITES_SECTION_KEY,
        gt`Favorites`,
        false,
        favoriteModels.map((model) => modelRow(model, "favorite")),
      );
    }
    if (forTab === "all" && recentModels.length > 0) {
      pushSection(
        RECENT_SECTION_KEY,
        gt({ context: "heading for recently picked models" })`Recent`,
        false,
        recentModels.map((model) => modelRow(model, "recent")),
      );
    }
    const lockedOut: Array<{
      readonly key: string;
      readonly label: string;
    }> = [];
    const offersSetup = (entry: ProviderInstanceEntry) =>
      canOpenProviderSetup &&
      isProviderInstancePickerVisible(entry) &&
      matchesLockedProvider(entry) &&
      shouldOfferModelPickerSetup(entry, modelOptionsByInstance.get(entry.instanceId) ?? []);
    const setupCount = instanceEntries.filter(offersSetup).length;
    for (const item of poolIndex.railItems) {
      if (forTab !== "all" && item.tab !== forTab) continue;
      const entry =
        item.kind === "pool"
          ? (entryByInstanceId.get(
              targetInstanceIdByPoolId.get(item.poolId) ?? item.representative.instanceId,
            ) ?? item.representative)
          : item.entry;
      const sectionLabel = item.label;
      const sectionKey =
        item.kind === "pool" ? `section:${item.tab}` : `section:${entry.instanceId}`;
      if (!item.members.some(matchesLockedProvider)) {
        lockedOut.push({ key: sectionKey, label: sectionLabel });
        continue;
      }
      const models = sortProviderModelItems(
        pickableModels.filter((model) => model.instanceId === entry.instanceId),
        { favoriteModelKeys: favoritesSet, groupFavorites: false, instanceOrder: [] },
      );
      const subProviders = entry.snapshot.subProviders ?? [];
      const section: ListRow[] = [];
      if (subProviders.length > 0) {
        // A provider whose models run on several backends folds each backend's models under it.
        const { ungrouped, groups } = groupModelsBySubProvider(
          models,
          subProviders,
          (model) => model.subProvider,
        );
        section.push(...ungrouped.map((model) => modelRow(model)));
        for (const { subProvider, models: subProviderModels } of groups) {
          const key = modelPickerSubProviderSectionKey(entry.instanceId, subProvider.name);
          const expanded =
            subProvider.unavailableReason === undefined && expandedSubProviderKeys.has(key);
          section.push(
            {
              kind: "subProvider",
              key,
              name: subProvider.name,
              unavailableReason: subProvider.unavailableReason,
              count: subProviderModels.length,
              expanded,
            },
            ...(expanded
              ? subProviderModels.map((model) => ({
                  ...modelRow(model),
                  underSubProvider: true as const,
                }))
              : []),
          );
        }
      }
      const isOlder = (model: ModelPickerItem) => model.isLegacy === true && !isFavorite(model);
      const older = subProviders.length > 0 ? [] : models.filter(isOlder);
      const expanded = expandedLegacyInstances.has(entry.instanceId);
      if (subProviders.length === 0) {
        section.push(
          ...[...models.filter((model) => !isOlder(model)), ...(expanded ? older : [])].map(
            (model) => modelRow(model),
          ),
        );
      }
      // The toggle trails the section, so expanding it reveals older models above it.
      if (older.length > 0) {
        section.push({
          kind: "legacy",
          key: modelPickerLegacySectionKey(entry.instanceId),
          expanded,
        });
      }
      const notice = formatProviderUpdateRequiredNotice(entry.snapshot, "", messages, locale);
      if (notice) {
        section.push({
          kind: "notice",
          key: `notice:${entry.instanceId}`,
          notice,
          canUpdateInSettings: !providerUpdateChannelLags(entry.snapshot),
        });
      }
      const setup = offersSetup(entry);
      // An enabled provider with nothing to list says why, instead of going missing.
      if (setup || section.length === 0) {
        section.push({
          kind: "status",
          key: `status:${entry.instanceId}`,
          entry,
          action: !setup
            ? null
            : setupCount > 1
              ? gt`Set up ${{ provider: entry.displayName }}`
              : gt`Open provider setup`,
        });
      }
      pushSection(sectionKey, sectionLabel, false, section);
    }
    for (const entry of lockedOut) {
      pushSection(entry.key, entry.label, true, []);
    }
    return out;
  };
  const rows = buildRows(tab);
  const showTabs = poolIndex.railItems.length > 1;
  const activePoolForStrip: Extract<ModelPickerRailItem, { readonly kind: "pool" }> | null =
    isSearching
      ? null
      : tab !== "all"
        ? (() => {
            const item = poolIndex.railItemByTab.get(tab);
            return item?.kind === "pool" ? item : null;
          })()
        : (poolIndex.poolItemByInstanceId.get(props.activeInstanceId) ?? null);
  const activePoolAutoDisabled = activePoolForStrip
    ? !hasEligibleAutoMember(activePoolForStrip, isEntryLockedOut)
    : false;
  const activePoolStripValue: AccountChoiceValue = (() => {
    if (!activePoolForStrip) return props.activeInstanceId;
    const explicit = stripChoiceByPoolId.get(activePoolForStrip.poolId);
    if (explicit === "auto") {
      if (!activePoolAutoDisabled) return "auto";
    } else if (explicit !== undefined) {
      return explicit;
    }
    if (
      !activePoolAutoDisabled &&
      props.onAccountRoutingChange &&
      ((props.accountRouting?.mode === "auto" &&
        props.accountRouting.poolId === activePoolForStrip.poolId) ||
        (activePoolForStrip.pool.mode !== "manual" &&
          !(
            props.accountRouting?.mode === "pinned" &&
            props.accountRouting.poolId === activePoolForStrip.poolId
          )))
    ) {
      return "auto";
    }
    return (
      targetInstanceIdByPoolId.get(activePoolForStrip.poolId) ??
      activePoolForStrip.representative.instanceId
    );
  })();
  const handleAccountStripChange = (
    poolItem: Extract<ModelPickerRailItem, { readonly kind: "pool" }>,
    nextValue: AccountChoiceValue,
  ) => {
    if (nextValue === "auto" && !hasEligibleAutoMember(poolItem, isEntryLockedOut)) {
      return;
    }
    setStripChoiceByPoolId((current) => {
      const next = new Map(current);
      next.set(poolItem.poolId, nextValue);
      return next;
    });
    const poolContainsActive = poolItem.members.some(
      (member) => member.instanceId === props.activeInstanceId,
    );
    const nextInstanceId = resolvePoolTargetInstanceId({
      poolItem,
      stripChoice: nextValue,
      activeInstanceId: props.activeInstanceId,
      accountRouting: props.accountRouting,
      model: poolContainsActive ? activeModelSlug || undefined : undefined,
      nowMs,
      isLockedOut: isEntryLockedOut,
    });
    const nextRouting: ThreadAccountRouting =
      nextValue === "auto"
        ? { mode: "auto", poolId: poolItem.poolId }
        : { mode: "pinned", poolId: poolItem.poolId };
    if (
      props.onAccountRoutingChange &&
      poolIndex.poolItemByInstanceId.get(props.activeInstanceId)?.poolId === poolItem.poolId
    ) {
      props.onAccountRoutingChange(nextRouting, nextInstanceId, activeModelSlug || undefined);
    }
  };

  const rowIndexByKey = new Map(rows.map((row, index) => [row.key, index] as const));
  const subProviderRowKeys = new Set(
    rows.flatMap((row) => (row.kind === "subProvider" ? [row.key] : [])),
  );
  const filteredItemKeys = rows.filter(isHighlightableRow).map((row) => row.key);
  const comboIndexByKey = new Map(filteredItemKeys.map((key, index) => [key, index] as const));
  const headerIndices =
    isSearching || tab !== "all"
      ? undefined
      : rows.flatMap((row, index) => (row.kind === "header" ? [index] : []));
  // The combobox finds the selected row by its place among all items, so the rows in view lead
  // in their own order and the rest follow.
  const allItemKeys = [
    ...new Set([
      ...filteredItemKeys,
      ...flatModels.map((model) => modelPickerModelKey(model.instanceId, model.slug)),
      ...favoriteModels.map((model) => modelPickerFavoriteKey(model.instanceId, model.slug)),
      ...recentModels.map((model) => modelPickerRecentKey(model.instanceId, model.slug)),
      ...flatModels
        .filter((model) => model.isLegacy)
        .map((model) => modelPickerLegacySectionKey(model.instanceId)),
      ...instanceEntries.flatMap((entry) =>
        (entry.snapshot.subProviders ?? []).map((subProvider) =>
          modelPickerSubProviderSectionKey(entry.instanceId, subProvider.name),
        ),
      ),
    ]),
  ];
  const pinnedKey = (model: ModelPickerItem | undefined) =>
    model === undefined
      ? null
      : isFavorite(model)
        ? modelPickerFavoriteKey(model.instanceId, model.slug)
        : recentModels.includes(model)
          ? modelPickerRecentKey(model.instanceId, model.slug)
          : null;
  const comboValue = [...effectiveSelectedModelKeySet].flatMap((key) => {
    const pinned = pinnedKey(modelByKey.get(key));
    return pinned ? [key, pinned] : [key];
  });
  const comboValueSet = new Set(comboValue);

  const updateRequiredNotices = isSearching
    ? instanceEntries.flatMap((entry) => {
        const notice = matchesLockedProvider(entry)
          ? formatProviderUpdateRequiredNotice(entry.snapshot, searchQuery, messages, locale)
          : null;
        return notice
          ? [
              {
                instanceId: entry.instanceId,
                notice,
                canUpdateInSettings: !providerUpdateChannelLags(entry.snapshot, searchQuery),
              },
            ]
          : [];
      })
    : [];

  // Favorites own the jump shortcuts; without any, the first models in the list do. A model
  // listed under Recent and again under its provider takes one shortcut, on its first row.
  const jumpModels = new Set<ModelPickerItem>();
  const modelJumpModelKeys = rows
    .filter((row): row is Extract<ListRow, { kind: "model" }> => {
      if (
        row.kind !== "model" ||
        jumpModels.has(row.model) ||
        !(
          isSearching ||
          tab !== "all" ||
          favoriteModels.length === 0 ||
          row.key.startsWith("favorite:")
        ) ||
        row.model.poolDisabledReason ||
        getModelDisabledReason?.(row.model.instanceId, row.model.slug)
      ) {
        return false;
      }
      jumpModels.add(row.model);
      return true;
    })
    .slice(0, MODEL_PICKER_JUMP_KEYBINDING_COMMANDS.length)
    .map((row) => row.key);
  const modelJumpLabelByKey = modelJumpLabelsByKey(
    modelJumpModelKeys,
    keybindings,
    props.terminalOpen,
  );
  const badgedInstanceIds = new Set(
    instanceEntries
      .filter((entry) => {
        const poolItem = poolIndex.poolItemByInstanceId.get(entry.instanceId);
        if (poolItem !== undefined && isPoolAutoActive(poolItem)) {
          return false;
        }
        return shouldShowInstanceBadge(entry, instanceEntries);
      })
      .map((entry) => entry.instanceId),
  );
  const badgeTextByInstanceId = new Map(
    instanceEntries
      .filter((entry) => badgedInstanceIds.has(entry.instanceId))
      .map(
        (entry) =>
          [entry.instanceId, resolveProviderInstanceInitials(entry, instanceEntries)] as const,
      ),
  );
  const highlightRow = (key: string) => {
    pickerContentRef.current
      ?.querySelector(`[data-model-picker-row="${CSS.escape(key)}"]`)
      ?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  };
  // The tab's list mounts fresh and draws its rows when it has measured, so Enter can pick from
  // it once its first row is in the document.
  const highlightWhenShown = (key: string) => {
    pendingHighlightRef.current?.disconnect();
    const root = pickerContentRef.current;
    if (!root) return;
    const observer = new MutationObserver(() => {
      if (!root.querySelector(`[data-model-picker-row="${CSS.escape(key)}"]`)) return;
      observer.disconnect();
      highlightRow(key);
    });
    observer.observe(root, { childList: true, subtree: true });
    pendingHighlightRef.current = observer;
  };
  const selectTab = (next: ModelPickerTab) => {
    if (next === tab && !isSearching) return;
    setSearchQuery("");
    setSelectedTab(next);
    const firstKey = buildRows(next, false).find(isHighlightableRow)?.key;
    if (firstKey) highlightWhenShown(firstKey);
  };
  const providerTabs = showTabs ? (
    <ModelPickerProviderTabs
      value={tab}
      onValueChange={selectTab}
      items={poolIndex.railItems}
      badgedInstanceIds={badgedInstanceIds}
      badgeTextByInstanceId={badgeTextByInstanceId}
      isLockedOut={(entry) => !matchesLockedProvider(entry)}
      {...(props.onAddProvider ? { onAddProvider: props.onAddProvider } : {})}
    />
  ) : null;
  const modelListExtraData = {
    badgedInstanceIds,
    badgeTextByInstanceId,
    favoritesSet,
    modelJumpLabelByKey,
    activeModelKey: displayedActiveModelKey,
    selectedModelKeySet: effectiveSelectedModelKeySet,
  };

  // Favorites and Recent lead the list, so the selected model's row there is the one the list
  // marks as selected. A model in neither has only its provider row, and a long list opens on it.
  const activePinnedKey =
    displayedActiveModelKey && tab === "all"
      ? pinnedKey(modelByKey.get(displayedActiveModelKey))
      : null;
  const initialScrollIndex =
    displayedActiveModelKey && !activePinnedKey
      ? rowIndexByKey.get(displayedActiveModelKey)
      : undefined;
  const activeRowKey = activePinnedKey && !isSearching ? activePinnedKey : displayedActiveModelKey;
  // Every tab keeps the height All opens at, so switching never resizes the popup.
  const listHeight = isSearching
    ? undefined
    : Math.min(
        LIST_MAX_PX,
        (tab === "all" ? rows : buildRows("all")).reduce(
          (sum, row) => sum + (fixedRowHeight(row) ?? NOTICE_ESTIMATED_PX),
          0,
        ) + LIST_PADDING_PX,
      );

  const scrollToSection = (direction: 1 | -1) => {
    // A section with no model to pick is passed by: the highlight could not follow the view there.
    // So is Recent, which repeats models the provider sections hold.
    const firstPickable = (headerIndex: number) => {
      for (let index = headerIndex + 1; index < rows.length; index++) {
        const row = rows[index]!;
        if (row.kind === "header") return undefined;
        if (isHighlightableRow(row)) return row;
      }
      return undefined;
    };
    const headers = headerIndices?.filter(
      (index) => rows[index]?.key !== RECENT_SECTION_KEY && firstPickable(index) !== undefined,
    );
    if (!headers || headers.length === 0) return;
    const highlightedIndex = highlightedModelKeyRef.current
      ? (rowIndexByKey.get(highlightedModelKeyRef.current) ?? -1)
      : -1;
    const current =
      sectionCursorRef.current >= 0
        ? sectionCursorRef.current
        : headers.findLastIndex((index) => index <= highlightedIndex);
    const next =
      current < 0
        ? direction === 1
          ? 0
          : headers.length - 1
        : (current + direction + headers.length) % headers.length;
    const headerIndex = headers[next]!;
    const header = rows[headerIndex];
    if (header?.kind === "header") announce(header.label, "model-picker");
    const firstKey = firstPickable(headerIndex)?.key;
    sectionCursorRef.current = next;
    void Promise.resolve(
      modelListRef.current?.scrollToIndex({ index: headerIndex, animated: false }),
    ).then(() => {
      // The combobox takes no highlight from code, and Enter must pick from the section in view,
      // so its first row is highlighted the way the pointer would.
      if (firstKey) highlightRow(firstKey);
      // That highlight reset the cursor, like any other.
      sectionCursorRef.current = next;
    });
  };

  const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      event.repeat ||
      isImeKeyDown(event) ||
      isCommandPaletteOpen(view)
    ) {
      return;
    }

    const command = resolveShortcutCommand(event, keybindings, {
      platform: navigator.platform,
      context: modelJumpShortcutContext,
    });
    if (command === "modelPicker.previousProvider" || command === "modelPicker.nextProvider") {
      event.preventDefault();
      event.stopPropagation();
      if (showTabs) {
        const order: ModelPickerTab[] = [
          "all",
          ...poolIndex.railItems
            .filter((item) => item.members.some(matchesLockedProvider))
            .map((item) => item.tab),
        ];
        const step = command === "modelPicker.nextProvider" ? 1 : -1;
        const next = order[(order.indexOf(tab) + step + order.length) % order.length]!;
        selectTab(next);
        announce(
          next === "all" ? gt`All models` : (poolIndex.railItemByTab.get(next)?.label ?? ""),
          "model-picker",
        );
        return;
      }
      if (isSearching) setSearchQuery("");
      scrollToSection(command === "modelPicker.nextProvider" ? 1 : -1);
      return;
    }
    const jumpIndex = modelPickerJumpIndexFromCommand(command ?? "");
    if (jumpIndex === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    const targetModelKey = modelJumpModelKeys[jumpIndex];
    if (!targetModelKey) {
      return;
    }
    const model = parseModelPickerModelKey(targetModelKey);
    if (!model) {
      return;
    }
    const selectedSlug = handleModelSelect(model.slug, model.instanceId);
    if (selectedSlug === null) return;
    const name = flatModels.find(
      (item) => item.slug === selectedSlug && item.instanceId === model.instanceId,
    )?.name;
    announce(gt`Model: ${{ name: name ?? selectedSlug }}`, "model-picker");
  };

  return (
    <>
      <WindowKeyDownListener onKeyDown={onWindowKeyDown} />
      <div
        ref={pickerContentRef}
        className={cn(
          "relative flex max-h-(--available-height) w-screen max-w-80 flex-col overflow-hidden bg-popover",
          props.side !== undefined &&
            // The provider column adds its 2.75rem to the list and options columns.
            (showTabs ? "min-[45rem]:max-w-[36.75rem]" : "min-[45rem]:max-w-136"),
          props.side !== undefined && "min-[45rem]:flex-row",
        )}
        style={isSearching && searchHeight > 0 ? { height: searchHeight } : undefined}
        data-model-picker-content="true"
      >
        <Combobox<string, boolean>
          inline
          items={allItemKeys}
          filteredItems={filteredItemKeys}
          filter={null}
          autoHighlight
          open
          virtualized
          multiple={onToggleModel !== undefined}
          value={onToggleModel ? comboValue : activeRowKey}
          onItemHighlighted={(modelKey, eventDetails) => {
            highlightedModelKeyRef.current = typeof modelKey === "string" ? modelKey : null;
            if (typeof modelKey !== "string") {
              if (activePoolForStrip?.pool.driver === "antigravity") {
                setHighlightedModelSlug(undefined);
              }
              return;
            }
            if (activePoolForStrip?.pool.driver === "antigravity") {
              const parsedHighlighted = parseModelPickerModelKey(modelKey);
              const belongsToActivePool =
                parsedHighlighted !== null &&
                poolIndex.poolItemByInstanceId.get(parsedHighlighted.instanceId)?.poolId ===
                  activePoolForStrip.poolId;
              setHighlightedModelSlug(belongsToActivePool ? parsedHighlighted.slug : undefined);
            }
            sectionCursorRef.current = -1;
            if (eventDetails.reason === "keyboard") {
              const index = rowIndexByKey.get(modelKey);
              if (index !== undefined) {
                void modelListRef.current?.scrollIndexIntoView?.({ index, animated: false });
              }
            }
          }}
          onValueChange={(value, details) => {
            const modelKey = Array.isArray(value)
              ? (value.find((key) => !comboValueSet.has(key)) ??
                comboValue.find((key) => !value.includes(key)))
              : value;
            if (typeof modelKey !== "string") {
              return;
            }
            const legacyInstanceId = parseModelPickerLegacySectionKey(modelKey);
            if (legacyInstanceId) {
              toggleLegacySection(legacyInstanceId);
              return;
            }
            if (subProviderRowKeys.has(modelKey)) {
              toggleSubProviderSection(modelKey);
              return;
            }
            const model = parseModelPickerModelKey(modelKey);
            if (model) {
              handleModelSelect(
                model.slug,
                model.instanceId,
                "shiftKey" in details.event && details.event.shiftKey === true,
              );
            }
          }}
        >
          <div
            className={cn(
              "flex min-h-0 flex-1 overflow-hidden",
              props.side !== undefined && "min-[45rem]:flex-none",
            )}
          >
            {providerTabs}
            <div
              className={cn(
                "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
                props.side !== undefined && "min-[45rem]:w-68 min-[45rem]:flex-none",
              )}
            >
              {instanceEntries.map((entry) =>
                entry.instanceId !== props.activeInstanceId &&
                isProviderInstancePickerReady(entry) &&
                matchesLockedProvider(entry) ? (
                  <ProviderWorkspaceModels
                    key={entry.instanceId}
                    environmentId={props.environmentId}
                    gitCwd={props.workspaceCwd ?? null}
                    instanceId={entry.instanceId}
                  />
                ) : null,
              )}
              <div className="shrink-0 border-b border-border p-1">
                <ComboboxPrimitive.Input
                  ref={searchInputRef}
                  placeholder={gt`Search models`}
                  aria-label={gt`Search models`}
                  className="h-7 w-full min-w-0 bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground"
                  value={searchQuery}
                  onChange={(e) => {
                    if (!isSearching) setSearchHeight(pickerContentRef.current?.offsetHeight ?? 0);
                    setSearchQuery(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (isImeKeyDown(e.nativeEvent)) {
                      (
                        e as typeof e & { preventBaseUIHandler?: () => void }
                      ).preventBaseUIHandler?.();
                      e.stopPropagation();
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      onRequestClose?.();
                      return;
                    }
                    if (
                      props.onFocusEffort &&
                      e.key === "ArrowRight" &&
                      !e.altKey &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      !e.shiftKey &&
                      e.currentTarget.selectionStart === searchQuery.length
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                      // Options show for the selected model, so a highlighted model is picked
                      // first; the owning popup then moves focus to that model's levels.
                      const highlighted = highlightedModelKeyRef.current
                        ? parseModelPickerModelKey(highlightedModelKeyRef.current)
                        : null;
                      const pickedNew =
                        highlighted !== null &&
                        modelPickerModelKey(highlighted.instanceId, highlighted.slug) !==
                          displayedActiveModelKey &&
                        handleModelSelect(highlighted.slug, highlighted.instanceId) !== null;
                      if (!pickedNew) props.onFocusEffort();
                      return;
                    }
                    if (e.key === "Enter" && highlightedModelKeyRef.current) {
                      (
                        e as typeof e & { preventBaseUIHandler?: () => void }
                      ).preventBaseUIHandler?.();
                      e.preventDefault();
                      e.stopPropagation();
                      const legacyInstanceId = parseModelPickerLegacySectionKey(
                        highlightedModelKeyRef.current,
                      );
                      if (legacyInstanceId) {
                        toggleLegacySection(legacyInstanceId);
                        return;
                      }
                      if (subProviderRowKeys.has(highlightedModelKeyRef.current)) {
                        toggleSubProviderSection(highlightedModelKeyRef.current);
                        return;
                      }
                      const model = parseModelPickerModelKey(highlightedModelKeyRef.current);
                      if (model) {
                        handleModelSelect(model.slug, model.instanceId, e.shiftKey);
                      }
                      return;
                    }
                    e.stopPropagation();
                  }}
                  onMouseDown={(e) => e.stopPropagation()}
                  onTouchStart={(e) => e.stopPropagation()}
                />
              </div>

              <ModelPickerList
                key={tab}
                listRef={modelListRef}
                rows={rows}
                height={listHeight}
                fillsColumn={props.side !== undefined}
                stickyHeaderIndices={headerIndices}
                initialScrollIndex={initialScrollIndex}
                extraData={modelListExtraData}
                renderItem={({ item: row }) => {
                  switch (row.kind) {
                    case "header":
                      return <SectionHeader row={row} />;
                    case "rule":
                      return (
                        <div aria-hidden="true" className="mx-2 my-1 border-t border-border" />
                      );
                    case "status":
                      return (
                        <ProviderStatusRow
                          entry={row.entry}
                          action={row.action}
                          onRequestClose={onRequestClose}
                          onOpenProviderSetup={onOpenProviderSetup}
                        />
                      );
                    case "notice":
                      return (
                        <UpdateRequiredNotice
                          notice={row.notice}
                          canUpdateInSettings={row.canUpdateInSettings}
                          onRequestClose={onRequestClose}
                        />
                      );
                    case "legacy":
                      return (
                        <ModelPickerRowItem
                          index={comboIndexByKey.get(row.key) ?? -1}
                          value={row.key}
                          aria-expanded={row.expanded}
                          className="text-muted-foreground data-highlighted:text-foreground"
                        >
                          {row.expanded
                            ? gt({ context: "collapses the list of older models" })`Show less`
                            : gt({ context: "expands the list of older models" })`Show more`}
                        </ModelPickerRowItem>
                      );
                    case "subProvider":
                      return row.unavailableReason === undefined ? (
                        <ModelPickerRowItem
                          index={comboIndexByKey.get(row.key) ?? -1}
                          value={row.key}
                          aria-expanded={row.expanded}
                          className="gap-2 text-muted-foreground data-highlighted:text-foreground"
                        >
                          <ChevronRightIcon
                            aria-hidden="true"
                            className={cn("size-3.5 shrink-0", row.expanded && "rotate-90")}
                          />
                          <span className="min-w-0 flex-1 truncate">{row.name}</span>
                          <span className="tabular-nums">{row.count}</span>
                        </ModelPickerRowItem>
                      ) : (
                        <div className="px-2 py-1.5 text-xs leading-snug text-muted-foreground">
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 truncate">{row.name}</span>
                            <span>
                              {gt({ context: "backend cannot be used right now" })`Unavailable`}
                            </span>
                          </div>
                          <p className="mt-0.5">{row.unavailableReason}</p>
                        </div>
                      );
                    case "model": {
                      const { model } = row;
                      const plainKey = modelPickerModelKey(model.instanceId, model.slug);
                      return (
                        <ModelListRow
                          key={row.key}
                          index={comboIndexByKey.get(row.key) ?? -1}
                          rowKey={row.key}
                          instanceId={model.instanceId}
                          slug={model.slug}
                          name={model.name}
                          subProvider={row.underSubProvider ? undefined : model.subProvider}
                          driverKind={model.driverKind}
                          providerDisplayName={model.instanceDisplayName}
                          providerAccentColor={model.instanceAccentColor}
                          acpRegistryAgentId={model.acpRegistryAgentId}
                          acpRegistryIconUrl={model.acpRegistryIconUrl}
                          isSelected={effectiveSelectedModelKeySet.has(plainKey)}
                          isFavorite={isFavorite(model)}
                          quietFavorite={row.inFavorites}
                          showInstanceBadge={badgedInstanceIds.has(model.instanceId)}
                          providerBadgeText={badgeTextByInstanceId.get(model.instanceId)}
                          showNewBadge={model.badge === "new"}
                          unavailable={model.isUnavailable === true}
                          jumpLabel={modelJumpLabelByKey.get(row.key) ?? null}
                          disabledReason={
                            model.poolDisabledReason ??
                            getModelDisabledReason?.(model.instanceId, model.slug) ??
                            null
                          }
                          level={props.getModelLevel?.(model.instanceId, model.slug) ?? null}
                          onToggleFavorite={togglePoolAwareFavorite}
                        />
                      );
                    }
                  }
                }}
              />
              <ComboboxEmpty className="empty:h-0">
                {rows.length > 0
                  ? null
                  : workspaceModelsScanning
                    ? gt`Searching project models…`
                    : gt`No models found`}
              </ComboboxEmpty>
              {updateRequiredNotices.map(({ instanceId, notice, canUpdateInSettings }) => (
                <UpdateRequiredNotice
                  key={instanceId}
                  notice={notice}
                  canUpdateInSettings={canUpdateInSettings}
                  onRequestClose={onRequestClose}
                  className="shrink-0 border-t border-border px-3"
                />
              ))}
              {props.side === undefined && activePoolForStrip ? (
                <ModelPickerAccountAccordion
                  poolItem={activePoolForStrip}
                  value={activePoolStripValue}
                  resolvedAutoInstanceId={resolvePoolTargetInstanceId({
                    poolItem: activePoolForStrip,
                    stripChoice: "auto",
                    activeInstanceId: props.activeInstanceId,
                    accountRouting: { mode: "auto", poolId: activePoolForStrip.poolId },
                    model:
                      highlightedModelSlug ??
                      (activePoolForStrip.members.some(
                        (member) => member.instanceId === props.activeInstanceId,
                      )
                        ? activeModelSlug || undefined
                        : undefined),
                    nowMs,
                    isLockedOut: isEntryLockedOut,
                    preserveCurrentWhenHealthy: false,
                  })}
                  showAuto={props.onAccountRoutingChange !== undefined}
                  autoDisabled={activePoolAutoDisabled}
                  highlightedModelSlug={
                    activePoolForStrip.pool.driver === "antigravity"
                      ? (highlightedModelSlug ??
                        (activePoolForStrip.members.some(
                          (member) => member.instanceId === props.activeInstanceId,
                        )
                          ? activeModelSlug || undefined
                          : undefined))
                      : undefined
                  }
                  nowMs={nowMs}
                  isLockedOut={isEntryLockedOut}
                  onValueChange={(next) => handleAccountStripChange(activePoolForStrip, next)}
                  onConfigurePool={
                    onOpenProviderSetup
                      ? () => {
                          onRequestClose?.();
                          onOpenProviderSetup(activePoolForStrip.representative.instanceId);
                        }
                      : undefined
                  }
                />
              ) : null}
              {props.listFooter}
            </div>
          </div>
        </Combobox>
        {props.side === undefined ? null : (
          <div className="flex min-h-0 shrink-0 flex-col border-border min-[45rem]:w-68 min-[45rem]:border-l">
            {props.side}
            {activePoolForStrip ? (
              <ModelPickerAccountAccordion
                poolItem={activePoolForStrip}
                value={activePoolStripValue}
                resolvedAutoInstanceId={resolvePoolTargetInstanceId({
                  poolItem: activePoolForStrip,
                  stripChoice: "auto",
                  activeInstanceId: props.activeInstanceId,
                  accountRouting: { mode: "auto", poolId: activePoolForStrip.poolId },
                  model:
                    highlightedModelSlug ??
                    (activePoolForStrip.members.some(
                      (member) => member.instanceId === props.activeInstanceId,
                    )
                      ? activeModelSlug || undefined
                      : undefined),
                  nowMs,
                  isLockedOut: isEntryLockedOut,
                  preserveCurrentWhenHealthy: false,
                })}
                showAuto={props.onAccountRoutingChange !== undefined}
                autoDisabled={activePoolAutoDisabled}
                highlightedModelSlug={
                  activePoolForStrip.pool.driver === "antigravity"
                    ? (highlightedModelSlug ??
                      (activePoolForStrip.members.some(
                        (member) => member.instanceId === props.activeInstanceId,
                      )
                        ? activeModelSlug || undefined
                        : undefined))
                    : undefined
                }
                nowMs={nowMs}
                isLockedOut={isEntryLockedOut}
                onValueChange={(next) => handleAccountStripChange(activePoolForStrip, next)}
                onConfigurePool={
                  onOpenProviderSetup
                    ? () => {
                        onRequestClose?.();
                        onOpenProviderSetup(activePoolForStrip.representative.instanceId);
                      }
                    : undefined
                }
                className="min-[45rem]:mt-auto"
              />
            ) : null}
            {props.sideFooter ? (
              <div
                className={cn(
                  "shrink-0 empty:hidden",
                  !activePoolForStrip && "min-[45rem]:mt-auto",
                )}
              >
                {props.sideFooter}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </>
  );
});
