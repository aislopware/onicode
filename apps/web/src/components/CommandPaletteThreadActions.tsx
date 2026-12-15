import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@onicode/client-runtime/connection";
import { scopeProjectRef } from "@onicode/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ScopedThreadRef,
} from "@onicode/contracts";
import { Atom } from "effect/reactivity";
import {
  ArchiveIcon,
  CheckIcon,
  CircleCheckIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HashIcon,
  type IconComponent,
  ListTreeIcon,
  UngroupIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MonitorUpIcon,
  PinIcon,
  PinOffIcon,
  RefreshCwIcon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  TimerIcon,
  Trash2Icon,
} from "~/icons";

import { useThreadActionMenu } from "../hooks/useThreadActionMenu";
import { canTurnThreadShellIntoProject } from "../hooks/useThreadActions";
import { useProject, useQuietThreadShell, useServerConfig } from "../state/entities";
import { useEnvironmentScope, useEnvironmentScopeDenied } from "../state/session";
import { canMoveThreadsAtom } from "../state/threadHandoff";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import { THREAD_ACTION_SHORTCUTS, type ThreadActionMenuId } from "./threadActionMenu.logic";

const ICONS: Record<string, IconComponent> = {
  "list-tree": ListTreeIcon,
  ungroup: UngroupIcon,
  archive: ArchiveIcon,
  "circle-check": CircleCheckIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  folder: FolderIcon,
  "folder-plus": FolderPlusIcon,
  "git-branch": GitBranchIcon,
  hash: HashIcon,
  "mail-open": MailOpenIcon,
  "message-square": MessageSquareIcon,
  "message-square-plus": MessageSquarePlusIcon,
  "monitor-up": MonitorUpIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  "square-arrow-down-left": SquareArrowDownLeftIcon,
  "square-arrow-out-up-right": SquareArrowOutUpRightIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadActionMenuId> = new Set([
  "rename",
  "project-settings",
  "copy-thread",
]);

const FALSE_ATOM = Atom.make(false);

const isConfigLoaded = (config: EnvironmentServerConfig | undefined) => config !== undefined;
const supportsAutoSettleOptOut = (config: EnvironmentServerConfig | undefined) =>
  config?.environment.capabilities.threadAutoSettleOptOut === true;
const supportsProjectFromScratch = (config: EnvironmentServerConfig | undefined) =>
  config?.environment.capabilities.threadProjectFromScratch === true;
const selectScratchWorkspaceRoot = (config: EnvironmentServerConfig | undefined) =>
  config?.scratchWorkspaceRoot ?? null;

const SEARCH_TERMS: Partial<Record<ThreadActionMenuId, ReadonlyArray<string>>> = {
  popout: ["popout", "pop out", "detach", "window", "new window", "main window"],
};
/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const { threadRef } = input;
  const environmentId = threadRef?.environmentId ?? null;
  const thread = useQuietThreadShell(threadRef);
  const project = useProject(
    thread === null ? null : scopeProjectRef(thread.environmentId, thread.projectId),
  );
  const configLoaded = useServerConfig(environmentId, isConfigLoaded);
  const autoSettleOptOut = useServerConfig(environmentId, supportsAutoSettleOptOut);
  const projectFromScratchSupported = useServerConfig(environmentId, supportsProjectFromScratch);
  const scratchWorkspaceRoot = useServerConfig(environmentId, selectScratchWorkspaceRoot);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canTriage = !useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  const canMoveThreads = useAtomValue(
    environmentId === null ? FALSE_ATOM : canMoveThreadsAtom(environmentId),
  );
  const canTurnIntoProject = canTurnThreadShellIntoProject({
    thread,
    project,
    supportsProjectFromScratch: projectFromScratchSupported,
    scratchWorkspaceRoot,
  });
  const { readMenu } = useThreadActionMenu(input);
  const menu = readMenu({
    thread,
    configLoaded,
    autoSettleOptOut,
    canOperate,
    canTriage,
    canMoveThreads,
    canTurnIntoProject,
  });
  if (!menu) return [];

  const toPaletteItem = (
    item: ContextMenuItem<ThreadActionMenuId>,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [...(SEARCH_TERMS[item.id] ?? [])],
      title: item.label,
      icon: Icon ? <Icon className={ITEM_ICON_CLASS} /> : null,
      ...(item.detail ? { description: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    if (item.children) {
      // Palette search lists children directly, so they inherit the parent's disabled state.
      const children = item.children.flatMap(
        (child) => toPaletteItem(item.disabled ? { ...child, disabled: true } : child) ?? [],
      );
      if (children.length === 0) return null;
      return {
        ...shared,
        kind: "submenu",
        addonIcon: Icon ? <Icon className={ADDON_ICON_CLASS} /> : null,
        groups: [{ value: shared.value, label: item.label, items: children }],
      };
    }
    const shortcutCommand = THREAD_ACTION_SHORTCUTS[item.id];
    return {
      ...shared,
      kind: "action",
      ...(shortcutCommand ? { shortcutCommand } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.checked
        ? {
            titleTrailingContent: (
              <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground" />
            ),
          }
        : {}),
      run: () => menu.run(item.id),
    };
  };

  return menu.items.flatMap((item) => toPaletteItem(item) ?? []);
}
