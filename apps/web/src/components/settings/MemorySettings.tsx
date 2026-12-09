import { useAtomValue } from "@effect/atom-react";
import { formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  isLocalMemoryScope,
  memoryConsolidationProjectId,
  memoryNotesTotalBytes,
  memoryScopeLabel,
  memoryScopeStats,
  partitionMemoryScopes,
  searchMemoryScopes,
  splitScopeNotes,
  type MemoryScopeStats,
} from "@onicode/client-runtime/state/memory";
import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  MEMORY_INDEX_MAX_BYTES,
  type EnvironmentId,
  type MemoryNoteRef,
  type MemoryNoteSummary,
  type MemoryScopeId,
  type MemoryScopeSummary,
  type ProjectId,
  type ThreadId,
} from "@onicode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  EllipsisIcon,
  FolderIcon,
  GlobeIcon,
  MoonIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
  XIcon,
} from "~/icons";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { isImeKeyDown } from "../../lib/imeKeyDown";
import { useQuietThreadShell } from "../../state/entities";
import type { EnvironmentPresentation } from "../../state/environments";
import { memoryEnvironment, memoryOfferedAtom, memoryTidyOfferedAtom } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Switch } from "../ui/switch";
import { Tabs, TabsList, TabsTab } from "../ui/tabs";
import { toastManager } from "../ui/toast";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { MemoryNoteDialog } from "./MemoryNoteDialog";
import { scheduleLabel } from "./scheduledTasksSettings.logic";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

type OpenNote = { readonly scope: MemoryScopeSummary; readonly name: string | null };
type NoteTab = "preferences" | "facts";

const SEARCH_NOTES_INITIAL_LIMIT = 30;

export interface MemoryRouteUpdate {
  readonly scope?: MemoryScopeId | undefined;
  readonly note?: string | undefined;
  readonly replace?: boolean;
}

function failureText(
  result: AtomCommandResult<unknown, unknown>,
  messages: Parameters<typeof errorDisplayMessage>[1],
  fallback: string,
) {
  return result._tag === "Failure"
    ? (errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? fallback)
    : fallback;
}

function formatSize(
  bytes: number | null | undefined,
  locale: string | undefined,
  messages: ReturnType<typeof useMessages>,
): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return null;
  return formatCapacity(bytes, locale, messages);
}

export function MemorySettingsPanel({
  routeScope,
  routeNote,
  onRouteChange,
}: {
  readonly routeScope?: MemoryScopeId | undefined;
  readonly routeNote?: string | undefined;
  readonly onRouteChange?: (next: MemoryRouteUpdate) => void;
} = {}) {
  const setting = useSearchableSetting();
  const { scope, environment } = useSettingsScope();
  const projectIds =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members
          .filter((member) => member.environmentId === environment?.environmentId)
          .map((member) => member.id)
      : null;
  return (
    <SettingsPageContainer>
      {environment ? (
        <EnvironmentMemory
          key={environment.environmentId}
          environment={environment}
          projectIds={projectIds}
          routeScope={routeScope}
          routeNote={routeNote}
          onRouteChange={onRouteChange}
        />
      ) : (
        <SettingsSection {...setting("memory")}>
          <SettingsRow
            title={<T>No environment connected</T>}
            description={<T>Connect an environment to see the notes its agents saved.</T>}
          />
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentMemory({
  environment,
  projectIds,
  routeScope,
  routeNote,
  onRouteChange,
}: {
  readonly environment: EnvironmentPresentation;
  /** The selected project's checkouts here; null shows every repository. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
  readonly routeScope: MemoryScopeId | undefined;
  readonly routeNote: string | undefined;
  readonly onRouteChange: ((next: MemoryRouteUpdate) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const setting = useSearchableSetting();
  const environmentId = environment.environmentId;
  const offered = useAtomValue(memoryOfferedAtom(environmentId));
  const query = useEnvironmentQuery(
    offered ? memoryEnvironment.list({ environmentId, input: {} }) : null,
    messages,
  );
  const canEdit = useAtomValue(memoryEnvironment.write.permissionAtom(environmentId));
  const restoreNote = useAtomCommand(memoryEnvironment.restore, { reportFailure: false });
  const [localScopeId, setLocalScopeId] = useState<MemoryScopeId | null>(null);
  const [localOpen, setLocalOpen] = useState<OpenNote | null>(null);
  const [creatingIn, setCreatingIn] = useState<MemoryScopeSummary | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [showFolder, setShowFolder] = useState(false);
  const intro = setting("memory");

  if (!offered) {
    return (
      <SettingsSection {...intro}>
        <SettingsRow
          title={<T>Memory needs a newer server</T>}
          description={
            <T>This environment's server does not keep memory. Update Onicode on it to use it.</T>
          }
        />
      </SettingsSection>
    );
  }

  if (query.data === null) {
    return (
      <SettingsSection {...intro}>
        {query.error !== null ? (
          <SettingsRow
            title={gt`Could not load memory`}
            description={query.error}
            control={
              <Button size="xs" variant="outline" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            }
          />
        ) : (
          <div className="grid gap-3 px-4 py-3">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-full" />
          </div>
        )}
      </SettingsSection>
    );
  }

  const list = query.data;
  const visibleScopes = list.scopes.filter(
    (scope) =>
      projectIds === null ||
      scope.scope === "global" ||
      (scope.projectIds ?? []).some((id) => projectIds.includes(id)),
  );

  // When Settings already targets a single project, land straight in its repository scope.
  const projectMatchingScope =
    projectIds === null
      ? undefined
      : visibleScopes.find((candidate) => candidate.scope !== "global");
  // When routed via URL search params, let the URL be the sole source of truth so Back and scope switches work.
  const requestedScopeId = onRouteChange !== undefined ? routeScope : localScopeId;
  const activeScope =
    requestedScopeId !== undefined && requestedScopeId !== null
      ? projectIds !== null
        ? (visibleScopes.find((candidate) => candidate.scope === requestedScopeId) ??
          projectMatchingScope)
        : (visibleScopes.find((candidate) => candidate.scope === requestedScopeId) ??
          list.scopes.find((candidate) => candidate.scope === requestedScopeId))
      : projectMatchingScope;

  const globalScope = visibleScopes.find((candidate) => candidate.scope === "global") ?? null;

  const selectScope = (scopeId: MemoryScopeId | undefined) => {
    setLocalOpen(null);
    setCreatingIn(null);
    if (onRouteChange !== undefined) {
      onRouteChange({ scope: scopeId, note: undefined });
    } else {
      setLocalScopeId(scopeId ?? null);
    }
  };

  const openNote = (scope: MemoryScopeSummary, name: string | null) => {
    if (name === null) {
      setCreatingIn(scope);
      return;
    }
    setCreatingIn(null);
    if (
      activeScope !== undefined &&
      activeScope.scope === scope.scope &&
      onRouteChange !== undefined
    ) {
      setLocalOpen(null);
      onRouteChange({
        scope: activeScope.scope,
        note: name,
        replace: true,
      });
      return;
    }
    // From Overview search, open the note over the search list without mutating ?scope or writing an ambiguous ?note.
    setLocalOpen({ scope, name });
  };

  const closeNote = () => {
    setCreatingIn(null);
    setLocalOpen(null);
    if (routeNote !== undefined) {
      onRouteChange?.({ scope: routeScope, note: undefined, replace: true });
    }
  };

  const handleDeletedNote = (
    ref: MemoryNoteRef,
    title: string,
    revisionId?: string,
    stillOpen = true,
  ) => {
    if (stillOpen) closeNote();
    const toastId = toastManager.add({
      type: "info",
      title: gt`Deleted "${{ title }}"`,
      description: gt`You can still restore it from Recently deleted.`,
      ...(revisionId !== undefined
        ? {
            actionProps: {
              children: gt`Undo`,
              onClick: () => {
                toastManager.close(toastId);
                void restoreNote({ environmentId, input: { ...ref, revisionId } }).then((res) => {
                  if (res._tag === "Failure") {
                    toastManager.add({
                      type: "error",
                      title: gt`Could not restore "${{ title }}"`,
                      description: failureText(res, messages, gt`The request failed.`),
                    });
                  }
                });
              },
            },
          }
        : {}),
    });
  };

  const explicitRouteScope =
    routeScope !== undefined
      ? visibleScopes.find((candidate) => candidate.scope === routeScope)
      : undefined;
  const routeNoteUnavailable =
    routeNote !== undefined && routeScope !== undefined && explicitRouteScope === undefined;
  const routeOpenScope =
    routeNote !== undefined
      ? routeScope !== undefined
        ? explicitRouteScope
        : (activeScope ??
          visibleScopes.find(
            (candidate) =>
              candidate.notes.some((note) => note.name === routeNote) ||
              candidate.deleted.some((note) => note.name === routeNote),
          ))
      : undefined;
  const activeDialog: OpenNote | null =
    creatingIn !== null
      ? { scope: creatingIn, name: null }
      : localOpen !== null
        ? localOpen
        : routeNote !== undefined && routeOpenScope !== undefined
          ? { scope: routeOpenScope, name: routeNote }
          : null;

  return (
    <>
      {routeNoteUnavailable ? (
        <SettingsGroup>
          <SettingsRow
            title={<T>Note unavailable in this scope</T>}
            description={
              <T>
                The requested memory note belongs to another repository outside the current filter.
              </T>
            }
            control={
              <Button size="xs" variant="outline" onClick={closeNote}>
                <T>Dismiss</T>
              </Button>
            }
          />
        </SettingsGroup>
      ) : null}
      {activeScope !== undefined ? (
        <MemoryScopeDetailView
          key={activeScope.scope}
          environmentId={environmentId}
          scope={activeScope}
          directory={list.directory}
          selectedProjectIds={projectIds}
          canEdit={canEdit}
          globalScope={projectIds !== null && activeScope.scope !== "global" ? globalScope : null}
          canGoBack={projectIds === null || activeScope.scope === "global"}
          backLabel={
            projectIds !== null && projectMatchingScope !== undefined
              ? memoryScopeLabel(projectMatchingScope, messages)
              : gt`All memory`
          }
          onBack={() =>
            selectScope(
              projectIds !== null && activeScope.scope === "global"
                ? projectMatchingScope?.scope
                : undefined,
            )
          }
          onSwitchScope={(scopeId) => selectScope(scopeId)}
          onOpenNote={(name) => openNote(activeScope, name)}
          onRefreshList={query.refresh}
        />
      ) : (
        <MemoryOverviewView
          introId={intro.id}
          introTitle={intro.title}
          scopes={visibleScopes}
          directory={list.directory}
          canEdit={canEdit}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          showFolder={showFolder}
          onToggleShowFolder={() => setShowFolder((value) => !value)}
          onSelectScope={(scopeId) => selectScope(scopeId)}
          onOpenNote={openNote}
        />
      )}
      {activeDialog !== null ? (
        <MemoryNoteDialog
          key={`${activeDialog.scope.scope}/${activeDialog.name ?? "__new__"}`}
          environmentId={environmentId}
          scope={activeDialog.scope}
          name={activeDialog.name}
          canEdit={canEdit}
          promoteAvailable={list.promoteAvailable}
          selectedProjectIds={projectIds}
          onOpen={(name) => openNote(activeDialog.scope, name)}
          onDeleted={handleDeletedNote}
          onClose={closeNote}
        />
      ) : null}
    </>
  );
}

function MemoryOverviewView({
  introId,
  introTitle,
  scopes,
  directory,
  canEdit,
  searchQuery,
  onSearchQueryChange,
  showFolder,
  onToggleShowFolder,
  onSelectScope,
  onOpenNote,
}: {
  readonly introId: string;
  readonly introTitle: string;
  readonly scopes: ReadonlyArray<MemoryScopeSummary>;
  readonly directory: string;
  readonly canEdit: boolean;
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly showFolder: boolean;
  readonly onToggleShowFolder: () => void;
  readonly onSelectScope: (scopeId: MemoryScopeId) => void;
  readonly onOpenNote: (scope: MemoryScopeSummary, name: string | null) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => {
      toastManager.add({ type: "success", title: gt`Copied folder path` });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy folder path`,
        description: error.message,
      });
    },
  });
  const partition = partitionMemoryScopes(scopes);
  const trimmedQuery = searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchResults = isSearching ? searchMemoryScopes(scopes, trimmedQuery, messages) : null;
  const totalSizeLabel = formatSize(partition.totalBytes, locale, messages);
  const otherSizeLabel = formatSize(partition.otherBytes, locale, messages);
  const activeSizeLabel = formatSize(partition.activeBytes, locale, messages);

  return (
    <div id={introId} tabIndex={-1} className="flex min-w-0 flex-col gap-6 outline-none">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-sm font-medium tracking-tight text-foreground">{introTitle}</h2>
            <p className="text-xs text-muted-foreground">
              <T>
                Notes Onicode remembers across threads and providers. Open any repository to review
                or ask Onicode to update them.
              </T>
            </p>
          </div>
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost" aria-label={gt`Memory folder and actions`} />
              }
            >
              <EllipsisIcon className="size-4" aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end">
              {canEdit && partition.global !== null ? (
                <MenuItem onClick={() => onOpenNote(partition.global!.scope, null)}>
                  <PlusIcon className="size-3.5" aria-hidden />
                  <T>Add global note manually</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={onToggleShowFolder}>
                <FolderIcon className="size-3.5" aria-hidden />
                {showFolder ? <T>Hide storage folder</T> : <T>Show storage folder</T>}
              </MenuItem>
              <MenuItem
                onClick={() => {
                  copyToClipboard(directory);
                }}
              >
                <CopyIcon className="size-3.5" aria-hidden />
                <T>Copy folder path</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>

        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <InputGroup>
              <InputGroupAddon>
                <SearchIcon className="size-3.5" aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                aria-label={gt`Search scopes or notes`}
                placeholder={gt`Search repositories or notes…`}
                role="searchbox"
                type="text"
                value={searchQuery}
                onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || isImeKeyDown(event.nativeEvent)) return;
                  if (searchQuery.length === 0) return;
                  event.preventDefault();
                  event.stopPropagation();
                  onSearchQueryChange("");
                }}
              />
              {isSearching ? (
                <InputGroupAddon align="inline-end">
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Clear search`}
                    onClick={() => onSearchQueryChange("")}
                  >
                    <XIcon className="size-3" aria-hidden />
                  </Button>
                </InputGroupAddon>
              ) : null}
            </InputGroup>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground">
          <span>
            <strong className="font-medium tabular-nums text-foreground">
              {partition.totalNotes}
            </strong>{" "}
            {gt`${plural({ count: partition.totalNotes }, { one: "note", other: "notes" })}`}
          </span>
          {totalSizeLabel !== null ? (
            <>
              <span aria-hidden>·</span>
              <span className="font-medium tabular-nums text-foreground">{totalSizeLabel}</span>
            </>
          ) : null}
          <span aria-hidden>·</span>
          <span>
            <strong className="font-medium tabular-nums text-foreground">
              {partition.totalPreferences}
            </strong>{" "}
            {gt`${plural({ count: partition.totalPreferences }, { one: "preference", other: "preferences" })}`}
          </span>
          <span aria-hidden>·</span>
          <span>
            <strong className="font-medium tabular-nums text-foreground">
              {partition.active.length}
            </strong>{" "}
            {gt`${plural({ count: partition.active.length }, { one: "active repository", other: "active repositories" })}`}
          </span>
          {partition.nightlyTidyCount > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span>
                <strong className="font-medium tabular-nums text-foreground">
                  {partition.nightlyTidyCount}
                </strong>{" "}
                <T>nightly tidy on</T>
              </span>
            </>
          ) : null}
          {partition.totalDeleted > 0 ? (
            <>
              <span aria-hidden>·</span>
              <span>
                <span className="tabular-nums">{partition.totalDeleted}</span> <T>deleted</T>
              </span>
            </>
          ) : null}
        </div>

        {showFolder ? (
          <SettingsGroup>
            <SettingsRow
              title={<T>Stored in</T>}
              description={<span className="font-mono wrap-anywhere">{directory}</span>}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    copyToClipboard(directory);
                  }}
                >
                  <CopyIcon className="size-3" aria-hidden />
                  <T>Copy</T>
                </Button>
              }
            />
          </SettingsGroup>
        ) : null}
      </div>

      {isSearching && searchResults !== null ? (
        <MemorySearchResults
          key={trimmedQuery}
          results={searchResults}
          onSelectScope={onSelectScope}
          onOpenNote={onOpenNote}
        />
      ) : (
        <div className="flex min-w-0 flex-col gap-6">
          {partition.global !== null ? (
            <SettingsGroup>
              <ScopeOverviewRow
                stats={partition.global}
                onSelect={() => onSelectScope(partition.global!.scope.scope)}
              />
            </SettingsGroup>
          ) : null}

          <SettingsSection
            title={gt`Active repositories`}
            headerAction={
              <span className="text-xs text-muted-foreground">
                <span className="tabular-nums">{partition.active.length}</span>
                {activeSizeLabel !== null ? (
                  <>
                    {" · "}
                    <span className="tabular-nums">{activeSizeLabel}</span>
                  </>
                ) : null}
              </span>
            }
          >
            {partition.active.length === 0 ? (
              <SettingsRow
                title={<T>No repository notes yet</T>}
                description={
                  <T>Agents add notes as they learn your preferences and repositories.</T>
                }
              />
            ) : (
              partition.active.map((stats) => (
                <ScopeOverviewRow
                  key={stats.scope.scope}
                  stats={stats}
                  onSelect={() => onSelectScope(stats.scope.scope)}
                />
              ))
            )}
          </SettingsSection>

          {partition.other.length > 0 ? (
            <FoldedSettingsSection
              id="memory-other-folders"
              title={<T>Other folders</T>}
              summary={
                otherSizeLabel !== null
                  ? gt`No active project · ${plural(
                      { folders: partition.other.length },
                      {
                        one: part`${{ folders: partition.other.length }} folder`,
                        other: part`${{ folders: partition.other.length }} folders`,
                      },
                    )} · ${plural(
                      { notes: partition.otherNotes },
                      {
                        one: part`${{ notes: partition.otherNotes }} note`,
                        other: part`${{ notes: partition.otherNotes }} notes`,
                      },
                    )} · ${{ size: otherSizeLabel }}`
                  : gt`No active project · ${plural(
                      { folders: partition.other.length },
                      {
                        one: part`${{ folders: partition.other.length }} folder`,
                        other: part`${{ folders: partition.other.length }} folders`,
                      },
                    )} · ${plural(
                      { notes: partition.otherNotes },
                      {
                        one: part`${{ notes: partition.otherNotes }} note`,
                        other: part`${{ notes: partition.otherNotes }} notes`,
                      },
                    )}`
              }
            >
              {partition.other.map((stats) => (
                <ScopeOverviewRow
                  key={stats.scope.scope}
                  stats={stats}
                  onSelect={() => onSelectScope(stats.scope.scope)}
                />
              ))}
            </FoldedSettingsSection>
          ) : null}
        </div>
      )}
    </div>
  );
}

function ScopeOverviewRow({
  stats,
  onSelect,
}: {
  readonly stats: MemoryScopeStats;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const label = memoryScopeLabel(stats.scope, messages);
  const sizeLabel = formatSize(stats.bytes, locale, messages);
  const subParts: Array<string> = [];
  if (stats.isGlobal) {
    subParts.push(gt`Shared across every project`);
  } else if (stats.latestUpdatedAt !== null) {
    subParts.push(
      gt`Updated ${{ time: formatRelativeTimeLabel(stats.latestUpdatedAt, undefined, messages) }}`,
    );
  }
  if (stats.totalNotes > 0) {
    subParts.push(
      gt`${plural({ preferences: stats.preferenceCount }, { one: part`${{ preferences: stats.preferenceCount }} preference`, other: part`${{ preferences: stats.preferenceCount }} preferences` })}, ${plural({ facts: stats.factCount }, { one: part`${{ facts: stats.factCount }} fact`, other: part`${{ facts: stats.factCount }} facts` })}`,
    );
  } else if (stats.deletedCount > 0) {
    subParts.push(
      gt`${plural({ count: stats.deletedCount }, { one: part`${{ count: stats.deletedCount }} deleted note`, other: part`${{ count: stats.deletedCount }} deleted notes` })}`,
    );
  } else {
    subParts.push(gt`No notes yet`);
  }

  return (
    <button
      type="button"
      onClick={onSelect}
      className="flex w-full min-w-0 items-center justify-between gap-4 px-4 py-3 text-left transition-colors duration-100 first:rounded-t-lg last:rounded-b-lg hover:bg-accent/60 focus-visible:outline-ring-inset"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {stats.isGlobal ? (
          <GlobeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : null}
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-ui font-medium text-foreground">
              {stats.isGlobal ? <T>Everywhere</T> : label}
            </span>
            {stats.isGlobal ? (
              <Badge size="sm" variant="secondary">
                <T>All projects</T>
              </Badge>
            ) : stats.isLocal ? (
              <Badge size="sm" variant="outline">
                <T>Local folder</T>
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">{subParts.join(" · ")}</p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
        {stats.indexOmitted > 0 ? (
          <SharedTooltipTrigger
            render={<span className="inline-flex text-warning-foreground" />}
            label={gt`${plural(
              { count: stats.indexOmitted },
              {
                one: part`${{ count: stats.indexOmitted }} note does not fit in the turn index (still searchable)`,
                other: part`${{ count: stats.indexOmitted }} notes do not fit in the turn index (still searchable)`,
              },
            )}`}
          >
            <TriangleAlertIcon className="size-3.5" aria-hidden />
          </SharedTooltipTrigger>
        ) : null}
        {stats.hasNightlyTidy ? (
          <SharedTooltipTrigger
            render={<span className="inline-flex text-muted-foreground" />}
            label={gt`Tidy memory nightly is on`}
          >
            <MoonIcon className="size-3.5" aria-hidden />
          </SharedTooltipTrigger>
        ) : null}
        {sizeLabel !== null && stats.totalNotes > 0 ? (
          <span className="tabular-nums">{sizeLabel}</span>
        ) : null}
        <Badge size="sm" variant="secondary">
          <span className="tabular-nums">{stats.totalNotes}</span>
        </Badge>
        <ChevronRightIcon className="size-3.5 text-muted-foreground" aria-hidden />
      </div>
    </button>
  );
}

function MemorySearchResults({
  results,
  onSelectScope,
  onOpenNote,
}: {
  readonly results: ReturnType<typeof searchMemoryScopes>;
  readonly onSelectScope: (scopeId: MemoryScopeId) => void;
  readonly onOpenNote: (scope: MemoryScopeSummary, name: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [showAllNotes, setShowAllNotes] = useState(false);
  if (results.scopes.length === 0 && results.notes.length === 0) {
    return (
      <SettingsGroup>
        <SettingsRow
          title={<T>No matching memory</T>}
          description={<T>Try another keyword, project name, or preference phrase.</T>}
        />
      </SettingsGroup>
    );
  }
  const visibleNotes = showAllNotes
    ? results.notes
    : results.notes.slice(0, SEARCH_NOTES_INITIAL_LIMIT);
  const hiddenNoteCount = results.notes.length - visibleNotes.length;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {results.scopes.length > 0 ? (
        <SettingsSection
          title={gt`Matching repositories`}
          headerAction={
            <span className="text-xs tabular-nums text-muted-foreground">
              {results.scopes.length}
            </span>
          }
        >
          {results.scopes.map((stats) => (
            <ScopeOverviewRow
              key={stats.scope.scope}
              stats={stats}
              onSelect={() => onSelectScope(stats.scope.scope)}
            />
          ))}
        </SettingsSection>
      ) : null}
      {results.notes.length > 0 ? (
        <SettingsSection
          title={gt`Matching notes`}
          headerAction={
            <span className="text-xs tabular-nums text-muted-foreground">
              {results.notes.length}
            </span>
          }
        >
          {visibleNotes.map(({ scope, note }) => (
            <CompactNoteRow
              key={`${scope.scope}:${note.name}`}
              note={note}
              scopeLabel={memoryScopeLabel(scope, messages)}
              onOpen={() => onOpenNote(scope, note.name)}
            />
          ))}
          {hiddenNoteCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowAllNotes(true)}
              className="flex w-full items-center justify-center px-4 py-2.5 text-xs font-medium text-muted-foreground transition-colors duration-100 last:rounded-b-lg hover:bg-accent/60 hover:text-foreground focus-visible:outline-ring-inset"
            >
              {gt`Show all ${{ count: results.notes.length }} matching notes`}
            </button>
          ) : null}
        </SettingsSection>
      ) : null}
    </div>
  );
}

function MemoryScopeDetailView({
  environmentId,
  scope,
  directory,
  selectedProjectIds,
  canEdit,
  globalScope,
  canGoBack,
  backLabel,
  onBack,
  onSwitchScope,
  onOpenNote,
  onRefreshList,
}: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly directory: string;
  readonly selectedProjectIds: ReadonlyArray<ProjectId> | null;
  readonly canEdit: boolean;
  readonly globalScope: MemoryScopeSummary | null;
  readonly canGoBack: boolean;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly onSwitchScope: (scopeId: MemoryScopeId) => void;
  readonly onOpenNote: (name: string | null) => void;
  readonly onRefreshList: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const { copyToClipboard } = useCopyToClipboard({
    onCopy: () => {
      toastManager.add({ type: "success", title: gt`Copied folder path` });
    },
    onError: (error) => {
      toastManager.add({
        type: "error",
        title: gt`Could not copy folder path`,
        description: error.message,
      });
    },
  });
  const scheduledTasksQuery = useEnvironmentQuery(
    scope.consolidationTaskId !== undefined
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
    messages,
  );
  const consolidationTask =
    scope.consolidationTaskId === undefined
      ? undefined
      : scheduledTasksQuery.data?.tasks.find((task) => task.id === scope.consolidationTaskId);
  const stats = memoryScopeStats(scope);
  const { preferences, facts } = splitScopeNotes(scope.notes);
  const [selectedTab, setSelectedTab] = useState<NoteTab | null>(null);
  const activeTab: NoteTab =
    selectedTab ?? (preferences.length > 0 || facts.length === 0 ? "preferences" : "facts");
  const [filter, setFilter] = useState("");
  const [forgetTargets, setForgetTargets] = useState<ReadonlyArray<MemoryNoteSummary> | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const [restoringAll, setRestoringAll] = useState(false);

  const canSchedule = useAtomValue(
    memoryEnvironment.setConsolidation.permissionAtom(environmentId),
  );
  const canRunTidyRpc = useAtomValue(memoryEnvironment.tidy.permissionAtom(environmentId));
  const tidyOffered = useAtomValue(memoryTidyOfferedAtom(environmentId));
  const canRunScheduledNow = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setConsolidation = useAtomCommand(memoryEnvironment.setConsolidation, {
    reportFailure: false,
  });
  const runMemoryTidy = useAtomCommand(memoryEnvironment.tidy, { reportFailure: false });
  const runScheduledNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    reportFailure: false,
  });
  const removeQuiet = useAtomCommand(memoryEnvironment.removeQuiet, { reportFailure: false });
  const restoreQuiet = useAtomCommand(memoryEnvironment.restoreQuiet, { reportFailure: false });

  const [togglingNightly, setTogglingNightly] = useState(false);
  const [tidyingNow, setTidyingNow] = useState(false);
  const [tidyFailure, setTidyFailure] = useState<string | null>(null);
  const [watchingTidyThreadId, setWatchingTidyThreadId] = useState<ThreadId | null>(null);
  const refreshedTidyThreadRef = useRef<ThreadId | null>(null);
  const tidyShell = useQuietThreadShell(
    watchingTidyThreadId === null ? null : scopeThreadRef(environmentId, watchingTidyThreadId),
  );
  const tidyShellStatus = tidyShell?.latestRun?.status ?? null;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- refresh the memory list query once a launched tidy thread finishes
  useEffect(() => {
    if (watchingTidyThreadId === null || tidyShellStatus === null) return;
    if (
      tidyShellStatus !== "completed" &&
      tidyShellStatus !== "interrupted" &&
      tidyShellStatus !== "failed" &&
      tidyShellStatus !== "cancelled"
    ) {
      return;
    }
    if (refreshedTidyThreadRef.current === watchingTidyThreadId) return;
    refreshedTidyThreadRef.current = watchingTidyThreadId;
    onRefreshList();
  }, [watchingTidyThreadId, tidyShellStatus, onRefreshList]);

  const projectId = memoryConsolidationProjectId(scope, selectedProjectIds);
  const scopeTitle = stats.isGlobal ? gt`Everywhere` : memoryScopeLabel(scope, messages);
  const totalSizeLabel = formatSize(stats.bytes, locale, messages);
  const indexSizeLabel = formatSize(stats.indexBytes, locale, messages);
  const indexCapLabel = formatSize(MEMORY_INDEX_MAX_BYTES, locale, messages);

  const tabNotes = activeTab === "preferences" ? preferences : facts;
  const trimmedFilter = filter.trim().toLowerCase();
  const shownNotes =
    trimmedFilter.length === 0
      ? tabNotes
      : tabNotes.filter((note) =>
          `${note.title} ${note.description} ${note.name}`.toLowerCase().includes(trimmedFilter),
        );
  const shownBytes = memoryNotesTotalBytes(tabNotes);
  const shownSizeLabel = formatSize(shownBytes, locale, messages);
  const deletedBytes = memoryNotesTotalBytes(scope.deleted);
  const deletedSizeLabel = formatSize(deletedBytes, locale, messages);

  const useMemoryTidyRpc = tidyOffered && canRunTidyRpc;
  const useScheduledRunNow =
    !useMemoryTidyRpc && scope.consolidationTaskId !== undefined && canRunScheduledNow;
  const canTidyNow = projectId !== undefined && (useMemoryTidyRpc || useScheduledRunNow);

  const toggleNightly = async (enabled: boolean) => {
    if (projectId === undefined) return;
    setTogglingNightly(true);
    setTidyFailure(null);
    const result = await setConsolidation({
      environmentId,
      input: { projectId, enabled },
    });
    setTogglingNightly(false);
    if (result._tag === "Failure") {
      setTidyFailure(failureText(result, messages, gt`Could not update nightly tidying.`));
    }
  };

  const triggerTidyNow = async () => {
    if (projectId === undefined || tidyingNow) return;
    setTidyingNow(true);
    setTidyFailure(null);
    const result = useMemoryTidyRpc
      ? await runMemoryTidy({ environmentId, input: { projectId } })
      : useScheduledRunNow && scope.consolidationTaskId !== undefined
        ? await runScheduledNow({ environmentId, input: { id: scope.consolidationTaskId } })
        : null;
    setTidyingNow(false);
    if (result === null) return;
    if (result._tag === "Failure") {
      setTidyFailure(failureText(result, messages, gt`Could not start memory tidying.`));
      return;
    }
    let threadId: ThreadId | null = null;
    if ("scope" in result.value) {
      threadId = result.value.threadId;
      if (threadId === null) {
        setTidyFailure(gt`Could not start a tidying thread right now.`);
        return;
      }
    } else {
      if (result.value.task.lastRunStatus === "failed") {
        setTidyFailure(
          result.value.task.lastRunError ?? gt`Could not start a tidying thread right now.`,
        );
        return;
      }
      threadId = result.value.threadId ?? result.value.task.threadId ?? null;
    }
    if (threadId !== null) {
      refreshedTidyThreadRef.current = null;
      setWatchingTidyThreadId(threadId);
    }
    const toastId = toastManager.add({
      type: "success",
      title: gt`Tidying memory for ${{ scope: scopeTitle }}`,
      description: gt`An agent is checking notes for duplicates and stale facts.`,
      ...(threadId !== null
        ? {
            actionProps: {
              children: gt`Open thread`,
              onClick: () => {
                toastManager.close(toastId);
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
                });
              },
            },
          }
        : {}),
    });
  };

  const forgetFolder = async () => {
    const targets = forgetTargets;
    if (targets === null || targets.length === 0) {
      setForgetTargets(null);
      return;
    }
    setForgetting(true);
    let failed = 0;
    for (const note of targets) {
      const result = await removeQuiet({
        environmentId,
        input: { scope: scope.scope, name: note.name },
      });
      if (result._tag === "Failure") failed += 1;
    }
    onRefreshList();
    setForgetting(false);
    setForgetTargets(null);
    if (failed === 0) {
      toastManager.add({
        type: "info",
        title: gt`Moved notes from ${{ scope: scopeTitle }} to Recently deleted`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Some notes could not be deleted`,
      });
    }
  };

  const restorableDeleted = scope.deleted.filter(
    (note): note is MemoryNoteSummary & { readonly latestRevisionId: string } =>
      note.latestRevisionId !== undefined,
  );

  const restoreAllDeleted = async () => {
    if (restoringAll || restorableDeleted.length === 0) return;
    const targets = [...restorableDeleted];
    setRestoringAll(true);
    let failed = 0;
    for (const note of targets) {
      const result = await restoreQuiet({
        environmentId,
        input: {
          scope: scope.scope,
          name: note.name,
          revisionId: note.latestRevisionId,
          onlyIfDeleted: true,
        },
      });
      if (result._tag === "Failure") failed += 1;
    }
    onRefreshList();
    setRestoringAll(false);
    if (failed === 0) {
      toastManager.add({
        type: "success",
        title: gt`Restored deleted notes for ${{ scope: scopeTitle }}`,
      });
    } else {
      toastManager.add({
        type: "error",
        title: gt`Some notes could not be restored`,
      });
    }
  };

  const configuredSchedule =
    consolidationTask === undefined
      ? null
      : scheduleLabel(
          consolidationTask.schedule,
          timestampFormat,
          scheduledTasksQuery.data?.timeZone,
          consolidationTask.nextRunAt,
          messages,
          locale,
        );
  const lastRunDescription = (() => {
    if (tidyFailure !== null) return tidyFailure;
    if (consolidationTask?.lastRunAt) {
      const when = formatRelativeTimeLabel(consolidationTask.lastRunAt, undefined, messages);
      if (consolidationTask.lastRunStatus === "failed") {
        return configuredSchedule !== null
          ? gt`${{ schedule: configuredSchedule }} · Last run failed (${{ when }})`
          : gt`Last run failed (${{ when }})`;
      }
      return configuredSchedule !== null
        ? gt`${{ schedule: configuredSchedule }} · Last tidied ${{ when }}`
        : gt`Last tidied ${{ when }}`;
    }
    if (stats.hasNightlyTidy) {
      return configuredSchedule !== null
        ? gt`${{ schedule: configuredSchedule }} on the project's default model.`
        : gt`Scheduled automatically on the project's default model.`;
    }
    return gt`Merges duplicate notes and fixes or drops stale facts on the project's default model.`;
  })();

  return (
    <div id="memory" tabIndex={-1} className="flex min-w-0 flex-col gap-6 outline-none">
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="-ms-2 flex min-w-0 items-center gap-2">
            {canGoBack ? (
              <Button size="xs" variant="ghost" onClick={onBack}>
                <ArrowLeftIcon className="size-3.5" aria-hidden />
                <span className="max-w-40 truncate">{backLabel}</span>
              </Button>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            {globalScope !== null ? (
              <Button size="xs" variant="outline" onClick={() => onSwitchScope(globalScope.scope)}>
                <GlobeIcon className="size-3.5" aria-hidden />
                <span>
                  <T>Everywhere</T>{" "}
                  <span className="tabular-nums text-muted-foreground">
                    ({globalScope.notes.length})
                  </span>
                </span>
              </Button>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button size="icon-sm" variant="ghost" aria-label={gt`More repository actions`} />
                }
              >
                <EllipsisIcon className="size-4" aria-hidden />
              </MenuTrigger>
              <MenuPopup align="end">
                {canEdit ? (
                  <MenuItem onClick={() => onOpenNote(null)}>
                    <PlusIcon className="size-3.5" aria-hidden />
                    <T>Add note manually</T>
                  </MenuItem>
                ) : null}
                <MenuItem
                  onClick={() => {
                    copyToClipboard(directory);
                  }}
                >
                  <CopyIcon className="size-3.5" aria-hidden />
                  <T>Copy memory folder path</T>
                </MenuItem>
                {canEdit && !stats.isGlobal && !stats.isActive && scope.notes.length > 0 ? (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      variant="destructive"
                      onClick={() => {
                        setForgetTargets([...scope.notes]);
                      }}
                    >
                      <Trash2Icon className="size-3.5" aria-hidden />
                      <T>Forget all notes in folder…</T>
                    </MenuItem>
                  </>
                ) : null}
              </MenuPopup>
            </Menu>
          </div>
        </div>

        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="truncate text-base font-medium tracking-tight text-foreground">
              {scopeTitle}
            </h2>
            {stats.isGlobal ? (
              <Badge size="sm" variant="secondary">
                <T>All projects</T>
              </Badge>
            ) : isLocalMemoryScope(scope.scope) ? (
              <Badge size="sm" variant="outline">
                <T>Local folder</T>
              </Badge>
            ) : null}
            {!stats.isGlobal && !stats.isActive ? (
              <Badge size="sm" variant="outline">
                <T>No active project</T>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            <span className="tabular-nums">{stats.totalNotes}</span>{" "}
            {gt`${plural({ count: stats.totalNotes }, { one: "note", other: "notes" })}`}
            {totalSizeLabel !== null ? (
              <>
                {" · "}
                <span className="tabular-nums">{totalSizeLabel}</span>
              </>
            ) : null}
          </p>
        </div>
      </div>

      {projectId !== undefined || stats.indexOmitted > 0 ? (
        <SettingsGroup>
          {projectId !== undefined ? (
            <SettingsRow
              title={<T>Automatic tidying</T>}
              description={lastRunDescription}
              control={
                <div className="flex items-center gap-2">
                  {canTidyNow ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={tidyingNow}
                      onClick={() => void triggerTidyNow()}
                    >
                      <RefreshCwIcon className="size-3" aria-hidden />
                      {tidyingNow ? <T>Starting…</T> : <T>Tidy now</T>}
                    </Button>
                  ) : null}
                  <Switch
                    aria-label={gt`Tidy memory nightly`}
                    checked={stats.hasNightlyTidy}
                    disabled={!canSchedule || togglingNightly}
                    onCheckedChange={(next) => void toggleNightly(next)}
                  />
                </div>
              }
            />
          ) : null}
          {stats.indexOmitted > 0 ? (
            <SettingsRow
              title={
                <span className="inline-flex items-center gap-1.5 text-warning-foreground">
                  <TriangleAlertIcon className="size-3.5 shrink-0" aria-hidden />
                  <T>Turn index is full</T>
                </span>
              }
              description={
                indexSizeLabel !== null && indexCapLabel !== null
                  ? canTidyNow
                    ? gt`${plural(
                        { omitted: stats.indexOmitted },
                        {
                          one: part`${{ omitted: stats.indexOmitted }} note does not fit in the ${{ used: indexSizeLabel }} / ${{ cap: indexCapLabel }} turn index (still reachable via search). Run Tidy now to merge duplicates.`,
                          other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the ${{ used: indexSizeLabel }} / ${{ cap: indexCapLabel }} turn index (still reachable via search). Run Tidy now to merge duplicates.`,
                        },
                      )}`
                    : gt`${plural(
                        { omitted: stats.indexOmitted },
                        {
                          one: part`${{ omitted: stats.indexOmitted }} note does not fit in the ${{ used: indexSizeLabel }} / ${{ cap: indexCapLabel }} turn index (still reachable via search).`,
                          other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the ${{ used: indexSizeLabel }} / ${{ cap: indexCapLabel }} turn index (still reachable via search).`,
                        },
                      )}`
                  : canTidyNow
                    ? gt`${plural(
                        { omitted: stats.indexOmitted },
                        {
                          one: part`${{ omitted: stats.indexOmitted }} note does not fit in the turn index (still reachable via search). Run Tidy now to merge duplicates.`,
                          other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the turn index (still reachable via search). Run Tidy now to merge duplicates.`,
                        },
                      )}`
                    : gt`${plural(
                        { omitted: stats.indexOmitted },
                        {
                          one: part`${{ omitted: stats.indexOmitted }} note does not fit in the turn index (still reachable via search).`,
                          other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the turn index (still reachable via search).`,
                        },
                      )}`
              }
            />
          ) : null}
        </SettingsGroup>
      ) : null}

      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border">
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              if (value === "preferences" || value === "facts") {
                setSelectedTab(value);
                setFilter("");
              }
            }}
          >
            <TabsList>
              <TabsTab value="preferences">
                <span>
                  <T>Preferences</T>
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {preferences.length}
                </span>
              </TabsTab>
              <TabsTab value="facts">
                <span>
                  <T>Facts</T>
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">{facts.length}</span>
              </TabsTab>
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-2 pb-1.5">
            {shownSizeLabel !== null && tabNotes.length > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">{shownSizeLabel}</span>
            ) : null}
            {tabNotes.length > 5 || filter.length > 0 ? (
              <div className="w-44">
                <InputGroup>
                  <InputGroupAddon>
                    <SearchIcon className="size-3" aria-hidden />
                  </InputGroupAddon>
                  <InputGroupInput
                    aria-label={gt`Filter notes in this repository`}
                    placeholder={gt`Filter notes…`}
                    size="sm"
                    type="text"
                    value={filter}
                    onChange={(event) => setFilter(event.currentTarget.value)}
                  />
                </InputGroup>
              </div>
            ) : null}
          </div>
        </div>

        <SettingsGroup>
          {shownNotes.length === 0 ? (
            <SettingsRow
              title={
                trimmedFilter.length > 0 ? (
                  <T>No notes match this filter</T>
                ) : activeTab === "preferences" ? (
                  <T>No preferences saved here yet</T>
                ) : (
                  <T>No facts saved here yet</T>
                )
              }
              description={
                trimmedFilter.length > 0 ? (
                  <T>Try clearing the filter or switching tabs.</T>
                ) : activeTab === "preferences" ? (
                  <T>
                    Preferences record how you want agents to work and corrections you gave them.
                  </T>
                ) : (
                  <T>
                    Facts capture repository quirks and references that agents re-check when needed.
                  </T>
                )
              }
            />
          ) : (
            shownNotes.map((note) => (
              <CompactNoteRow key={note.name} note={note} onOpen={() => onOpenNote(note.name)} />
            ))
          )}
        </SettingsGroup>
      </div>

      {scope.deleted.length > 0 ? (
        <FoldedSettingsSection
          id="memory-deleted"
          title={<T>Recently deleted</T>}
          summary={
            deletedSizeLabel !== null
              ? gt`${plural(
                  { count: scope.deleted.length },
                  {
                    one: part`${{ count: scope.deleted.length }} note`,
                    other: part`${{ count: scope.deleted.length }} notes`,
                  },
                )} · ${{ size: deletedSizeLabel }}`
              : gt`${plural(
                  { count: scope.deleted.length },
                  {
                    one: part`${{ count: scope.deleted.length }} note`,
                    other: part`${{ count: scope.deleted.length }} notes`,
                  },
                )}`
          }
        >
          {scope.deleted.map((note) => (
            <CompactNoteRow
              key={`deleted-${note.name}`}
              note={note}
              deleted
              onOpen={() => onOpenNote(note.name)}
            />
          ))}
          {canEdit && restorableDeleted.length > 1 ? (
            <div className="flex justify-end px-4 py-2.5">
              <Button
                size="xs"
                variant="outline"
                disabled={restoringAll}
                onClick={() => void restoreAllDeleted()}
              >
                <RotateCcwIcon className="size-3" aria-hidden />
                {restoringAll ? <T>Restoring…</T> : <T>Restore all</T>}
              </Button>
            </div>
          ) : null}
        </FoldedSettingsSection>
      ) : null}

      <AlertDialog
        open={forgetTargets !== null}
        onOpenChange={(open) => {
          if (!forgetting && !open) setForgetTargets(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Forget all notes in ${{ scope: scopeTitle }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`${plural(
                { count: forgetTargets?.length ?? 0 },
                {
                  one: part`This note moves to Recently deleted, where you can still restore it or delete it forever.`,
                  other: part`All ${{ count: forgetTargets?.length ?? 0 }} notes move to Recently deleted, where you can still restore them or delete them forever.`,
                },
              )}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose disabled={forgetting} render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={forgetting} onClick={() => void forgetFolder()}>
              {forgetting ? <T>Forgetting…</T> : <T>Forget all notes</T>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function CompactNoteRow({
  note,
  scopeLabel,
  deleted = false,
  onOpen,
}: {
  readonly note: MemoryNoteSummary;
  readonly scopeLabel?: string | undefined;
  readonly deleted?: boolean;
  readonly onOpen: () => void;
}) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const sizeLabel = formatSize(note.sizeBytes, locale, messages);
  const timeLabel =
    note.updatedAt === undefined
      ? null
      : formatRelativeTimeLabel(note.updatedAt, undefined, messages);

  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full min-w-0 items-center justify-between gap-4 px-4 py-2.5 text-left transition-colors duration-100 first:rounded-t-lg last:rounded-b-lg hover:bg-accent/60 focus-visible:outline-ring-inset"
    >
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={`truncate text-ui font-medium ${
              deleted ? "text-muted-foreground" : "text-foreground"
            }`}
          >
            {note.title}
          </span>
          {note.confirmed === true && !deleted ? (
            <CheckIcon className="size-3.5 shrink-0 text-success-foreground" aria-hidden />
          ) : null}
          {scopeLabel !== undefined ? (
            <Badge size="sm" variant="secondary">
              <span className="max-w-44 truncate">{scopeLabel}</span>
            </Badge>
          ) : null}
          {deleted ? (
            <Badge size="sm" variant="outline">
              <T>Deleted</T>
            </Badge>
          ) : null}
        </div>
        {note.description.trim().length > 0 ? (
          <p className="truncate text-xs text-muted-foreground">{note.description}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
        {sizeLabel !== null ? <span className="tabular-nums">{sizeLabel}</span> : null}
        {timeLabel !== null ? <span className="whitespace-nowrap">{timeLabel}</span> : null}
        <ChevronRightIcon className="size-3.5 text-muted-foreground" aria-hidden />
      </div>
    </button>
  );
}
