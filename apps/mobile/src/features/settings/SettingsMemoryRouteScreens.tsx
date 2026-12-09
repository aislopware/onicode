import { useAtomValue } from "@effect/atom-react";
import { formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  buildAskOnicodeMemoryPrompt,
  isPreferenceMemoryType,
  memoryConsolidationProjectId,
  memoryNoteTypeLabel,
  memoryNotesTotalBytes,
  memoryScopeLabel,
  memoryScopeStats,
  memoryWriterLabel,
  offersMemory,
  offersMemoryTidy,
  partitionMemoryScopes,
  searchMemoryScopes,
  splitScopeNotes,
  type MemoryScopeStats,
} from "@onicode/client-runtime/state/memory";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  MEMORY_INDEX_MAX_BYTES,
  type EnvironmentId,
  type MemoryListResult,
  type MemoryNote,
  type MemoryNoteSummary,
  type MemoryNoteType,
  type MemoryReadResult,
  type MemoryRevision,
  type MemoryRevisionOp,
  type MemoryScopeId,
  type ProjectId,
  type ScheduledTask,
  type ThreadId,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import * as Clipboard from "expo-clipboard";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Linking, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu, AppBarSearch } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useProjects, useQuietThreadShell } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentPresentation } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createNewTaskDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import { useMarkdownPreviewStyles } from "../files/FileMarkdownPreview";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { hourCycleOption } from "../threads/messageTimestamp";
import { useSystem24HourClock } from "../threads/useMessageTimeFormatter";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage } from "./settings-navigation";
import {
  formatScheduledRunTime,
  formatScheduledTaskInterval,
  formatScheduledTimeOfDay,
} from "./scheduledTaskPresentation";

const NOTE_TYPES: ReadonlyArray<MemoryNoteType> = ["user", "feedback", "project", "reference"];
const SEARCH_NOTES_INITIAL_LIMIT = 30;
type NoteTab = "preferences" | "facts";
type NoteMode = "read" | "edit" | "history";

function describeTidySchedule(
  task: ScheduledTask | undefined,
  locale: string | undefined,
  is24Hour: boolean | undefined,
  messages: ReturnType<typeof useMessages>,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (task === undefined) return null;
  if (task.schedule.type === "webhook") return gt`On webhook`;
  if (task.schedule.type === "once") {
    const runAt = new Date(task.schedule.runAt);
    return gt`Once at ${{ time: formatScheduledRunTime(runAt, is24Hour, locale) }}`;
  }
  if (task.schedule.type === "interval") {
    return formatScheduledTaskInterval(task.schedule.everyMs, messages);
  }
  const time = formatScheduledTimeOfDay(task.schedule.timeOfDay, is24Hour, locale);
  return gt`Daily at ${{ time }}`;
}

const textEncoder = new TextEncoder();

function noteTextBytes(note: Pick<MemoryNote, "title" | "description" | "body" | "sizeBytes">) {
  if (typeof note.sizeBytes === "number" && Number.isFinite(note.sizeBytes)) return note.sizeBytes;
  return (
    textEncoder.encode(note.title).byteLength +
    textEncoder.encode(note.description).byteLength +
    textEncoder.encode(note.body).byteLength
  );
}

function formatSize(
  bytes: number | null | undefined,
  locale: string | undefined,
  messages: ReturnType<typeof useMessages>,
): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return null;
  return formatCapacity(bytes, locale, messages);
}

function MemoryPage(props: {
  readonly title: string;
  readonly menus?: ReadonlyArray<AppBarMenu>;
  readonly search?: AppBarSearch;
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title} menus={props.menus} search={props.search}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {props.children}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Runs one memory command and reports its failure in an alert; null when it failed. */
function useMemoryAction() {
  const gt = useGT();
  const messages = useMessages();
  const [busy, setBusy] = useState(false);
  const run = async <A, E>(
    failureTitle: string,
    call: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<A | null> => {
    setBusy(true);
    const result = await call();
    setBusy(false);
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        failureTitle,
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ?? gt`The request failed.`,
      );
    }
    return null;
  };
  return { busy, run };
}

export type SettingsMemoryRouteParams = {
  readonly environmentId?: EnvironmentId;
};

export function SettingsMemoryRouteScreen({
  route,
}: StaticScreenProps<SettingsMemoryRouteParams | undefined>) {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const [searchQuery, setSearchQuery] = useState("");
  const pinnedEnvironmentId = route?.params?.environmentId;
  const targets =
    pinnedEnvironmentId !== undefined
      ? availableTargets.filter((target) => target.environmentId === pinnedEnvironmentId)
      : selectedTargets;
  const selectedGroup =
    pinnedEnvironmentId !== undefined || selectedProjectKey === null
      ? undefined
      : projectGroups.find((group) => group.key === selectedProjectKey);
  return (
    <MemoryPage
      title={gt`Memory`}
      menus={pinnedEnvironmentId !== undefined ? undefined : [environmentMenu]}
      search={{
        value: searchQuery,
        onChangeText: setSearchQuery,
        onClear: () => setSearchQuery(""),
        placeholder: gt`Search repositories or notes…`,
        mode: "collapsible",
      }}
    >
      {targets.length > 0 ? (
        targets.map((environment) => (
          <EnvironmentMemoryOverview
            key={environment.environmentId}
            environment={environment}
            labelled={targets.length > 1}
            searchQuery={searchQuery}
            projectIds={
              selectedGroup === undefined
                ? null
                : new Set(
                    selectedGroup.members
                      .filter(
                        (member) => member.project.environmentId === environment.environmentId,
                      )
                      .map((member) => member.project.id),
                  )
            }
          />
        ))
      ) : (
        <Text className="px-2 text-base text-foreground-muted">
          {pinnedEnvironmentId !== undefined
            ? gt`Connect to this environment to see its memory.`
            : availableTargets.length === 0
              ? gt`Connect an environment to see its memory.`
              : gt`No environments match these filters. Change the filter above.`}
        </Text>
      )}
    </MemoryPage>
  );
}

function EnvironmentMemoryOverview(props: {
  readonly environment: SettingsTarget;
  readonly labelled: boolean;
  readonly searchQuery: string;
  readonly projectIds: ReadonlySet<ProjectId> | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const { environmentId, label } = props.environment;
  const offered = offersMemory(props.environment.serverConfig);
  const query = useEnvironmentQuery(
    offered ? memoryEnvironment.list({ environmentId, input: {} }) : null,
  );
  const projectIds = props.projectIds;
  const [expandedSearchFor, setExpandedSearchFor] = useState<string | null>(null);

  if (!offered) {
    return (
      <Text className="px-2 text-sm text-foreground-muted">
        {props.labelled
          ? gt`${{ environment: label }}: this server does not keep memory. Update Onicode on it to use it.`
          : gt`This environment's server does not keep memory. Update Onicode on it to use it.`}
      </Text>
    );
  }
  if (!query.data) {
    return query.error ? (
      <SettingsSection title={props.labelled ? label : undefined} footer={query.error}>
        <View className="p-4">
          <Button label={gt`Try again`} tone="secondary" onPress={query.refresh} />
        </View>
      </SettingsSection>
    ) : null;
  }

  const scopes = query.data.scopes.filter(
    (scope) =>
      projectIds === null ||
      scope.scope === "global" ||
      (scope.projectIds ?? []).some((projectId) => projectIds.has(projectId)),
  );
  const partition = partitionMemoryScopes(scopes);
  const trimmedQuery = props.searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchResults = isSearching ? searchMemoryScopes(scopes, trimmedQuery, messages) : null;
  const selectedIds = projectIds === null ? undefined : [...projectIds];

  const openScope = (scopeId: MemoryScopeId) =>
    navigation.navigate("SettingsMemoryScope", {
      environmentId,
      scope: scopeId,
      ...(selectedIds === undefined ? {} : { selectedProjectIds: selectedIds }),
    });
  const openNote = (scopeId: MemoryScopeId, name: string) =>
    navigation.navigate("SettingsMemoryNote", {
      environmentId,
      scope: scopeId,
      name,
      ...(selectedIds === undefined ? {} : { selectedProjectIds: selectedIds }),
    });
  const showAllSearchNotes = expandedSearchFor === trimmedQuery;

  const totalSize = formatSize(partition.totalBytes, locale, messages);
  const otherSize = formatSize(partition.otherBytes, locale, messages);
  const summaryLine = [
    gt`${plural({ count: partition.totalNotes }, { one: part`${{ count: partition.totalNotes }} note`, other: part`${{ count: partition.totalNotes }} notes` })}`,
    ...(totalSize !== null ? [totalSize] : []),
    gt`${plural({ count: partition.totalPreferences }, { one: part`${{ count: partition.totalPreferences }} preference`, other: part`${{ count: partition.totalPreferences }} preferences` })}`,
    gt`${plural({ count: partition.active.length }, { one: part`${{ count: partition.active.length }} active repo`, other: part`${{ count: partition.active.length }} active repos` })}`,
  ].join(" · ");

  if (isSearching && searchResults !== null) {
    if (searchResults.scopes.length === 0 && searchResults.notes.length === 0) {
      return (
        <EmptyState
          variant="plain"
          title={props.labelled ? `${label} · ${gt`No matches`}` : gt`No matching memory`}
          detail={gt`Try another keyword, project name, or preference phrase.`}
        />
      );
    }
    return (
      <>
        {searchResults.scopes.length > 0 ? (
          <SettingsSection
            title={
              props.labelled ? `${gt`Matching repositories`} · ${label}` : gt`Matching repositories`
            }
          >
            {searchResults.scopes.map((stats) => (
              <ScopeSummaryRow
                key={stats.scope.scope}
                stats={stats}
                onPress={() => openScope(stats.scope.scope)}
              />
            ))}
          </SettingsSection>
        ) : null}
        {searchResults.notes.length > 0 ? (
          <SettingsSection
            title={props.labelled ? `${gt`Matching notes`} · ${label}` : gt`Matching notes`}
          >
            {(showAllSearchNotes
              ? searchResults.notes
              : searchResults.notes.slice(0, SEARCH_NOTES_INITIAL_LIMIT)
            ).map(({ scope, note }) => (
              <MemoryNoteRow
                key={`${scope.scope}:${note.name}`}
                note={note}
                scopeLabel={memoryScopeLabel(scope, messages)}
                onPress={() => openNote(scope.scope, note.name)}
              />
            ))}
            {!showAllSearchNotes && searchResults.notes.length > SEARCH_NOTES_INITIAL_LIMIT ? (
              <ListActionRow
                label={gt`Show all ${{ count: searchResults.notes.length }} matching notes`}
                onPress={() => setExpandedSearchFor(trimmedQuery)}
              />
            ) : null}
          </SettingsSection>
        ) : null}
      </>
    );
  }

  return (
    <>
      <Text className="px-2 text-xs text-foreground-muted">
        {props.labelled ? `${label} · ${summaryLine}` : summaryLine}
      </Text>
      {partition.global !== null ? (
        <SettingsSection>
          <ScopeSummaryRow
            stats={partition.global}
            onPress={() => openScope(partition.global!.scope.scope)}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection
        title={props.labelled ? `${gt`Active repositories`} · ${label}` : gt`Active repositories`}
      >
        {partition.active.length === 0 ? (
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-oni-medium text-foreground">
              <T>No repository notes yet</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              <T>Agents add notes as they learn your preferences and repositories.</T>
            </Text>
          </View>
        ) : (
          partition.active.map((stats) => (
            <ScopeSummaryRow
              key={stats.scope.scope}
              stats={stats}
              onPress={() => openScope(stats.scope.scope)}
            />
          ))
        )}
      </SettingsSection>
      {partition.other.length > 0 ? (
        <SettingsSection>
          <ListRow
            icon="folder"
            label={gt`Other folders`}
            description={gt`No active project`}
            meta={
              <Text textRole="footnote" className="text-foreground-muted">
                {[
                  gt`${plural({ count: partition.other.length }, { one: part`${{ count: partition.other.length }} folder`, other: part`${{ count: partition.other.length }} folders` })}`,
                  gt`${plural({ count: partition.otherNotes }, { one: part`${{ count: partition.otherNotes }} note`, other: part`${{ count: partition.otherNotes }} notes` })}`,
                  ...(otherSize !== null ? [otherSize] : []),
                ].join(" · ")}
              </Text>
            }
            onPress={() =>
              navigation.navigate("SettingsMemoryOtherScopes", {
                environmentId,
              })
            }
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function ScopeSummaryRow(props: {
  readonly stats: MemoryScopeStats;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { stats } = props;
  const size = formatSize(stats.bytes, locale, messages);
  const metaParts = [
    gt`${plural({ count: stats.preferenceCount }, { one: part`${{ count: stats.preferenceCount }} preference`, other: part`${{ count: stats.preferenceCount }} preferences` })}`,
    gt`${plural({ count: stats.factCount }, { one: part`${{ count: stats.factCount }} fact`, other: part`${{ count: stats.factCount }} facts` })}`,
    ...(size !== null && stats.totalNotes > 0 ? [size] : []),
    ...(stats.hasNightlyTidy ? [gt`Nightly tidy`] : []),
  ];
  return (
    <ListRow
      icon={
        stats.indexOmitted > 0
          ? "exclamationmark.triangle"
          : stats.isGlobal
            ? "globe"
            : stats.isLocal
              ? "folder"
              : "doc.text"
      }
      label={stats.isGlobal ? gt`Everywhere` : memoryScopeLabel(stats.scope, messages)}
      description={
        stats.isGlobal
          ? gt`Shared across every project`
          : stats.isLocal
            ? gt`Local folder`
            : undefined
      }
      meta={
        <Text textRole="footnote" className="text-foreground-muted">
          {metaParts.join(" · ")}
        </Text>
      }
      onPress={props.onPress}
    />
  );
}

export function SettingsMemoryOtherScopesRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const query = useEnvironmentQuery(memoryEnvironment.list({ environmentId, input: {} }));
  const partition = partitionMemoryScopes(query.data?.scopes ?? []);

  return (
    <MemoryPage title={gt`Other folders`}>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Stored memory folders with no active project on this environment. Open a folder to review
          or forget its notes.
        </T>
      </Text>
      {query.data === null ? (
        query.error ? (
          <SettingsSection footer={query.error}>
            <View className="p-4">
              <Button label={gt`Try again`} tone="secondary" onPress={query.refresh} />
            </View>
          </SettingsSection>
        ) : (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Loading memory folders…</T>
          </Text>
        )
      ) : partition.other.length === 0 ? (
        <EmptyState
          variant="plain"
          title={gt`No other folders`}
          detail={gt`All stored memory belongs to your active projects.`}
        />
      ) : (
        <SettingsSection>
          {partition.other.map((stats) => (
            <ScopeSummaryRow
              key={stats.scope.scope}
              stats={stats}
              onPress={() =>
                navigation.navigate("SettingsMemoryScope", {
                  environmentId,
                  scope: stats.scope.scope,
                })
              }
            />
          ))}
        </SettingsSection>
      )}
    </MemoryPage>
  );
}

export function SettingsMemoryScopeRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeId;
  readonly selectedProjectIds?: ReadonlyArray<ProjectId>;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const is24Hour = useSystem24HourClock();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const { environmentId, scope: scopeId, selectedProjectIds } = route.params;
  const { presentation } = useEnvironmentPresentation(environmentId);
  const listQuery = useEnvironmentQuery(memoryEnvironment.list({ environmentId, input: {} }));
  const scope = listQuery.data?.scopes.find((entry) => entry.scope === scopeId);
  const tasksQuery = useEnvironmentQuery(
    scope?.consolidationTaskId !== undefined
      ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} })
      : null,
  );
  const canWrite = useAtomValue(memoryEnvironment.write.permissionAtom(environmentId));
  const canRestore = useAtomValue(memoryEnvironment.restore.permissionAtom(environmentId));
  const canConsolidate = useAtomValue(
    memoryEnvironment.setConsolidation.permissionAtom(environmentId),
  );
  const canTidyRpc = useAtomValue(memoryEnvironment.tidy.permissionAtom(environmentId));
  const canRunScheduledNow = useAtomValue(
    serverEnvironment.runScheduledTaskNow.permissionAtom(environmentId),
  );
  const setConsolidation = useAtomCommand(memoryEnvironment.setConsolidation, {
    reportFailure: false,
  });
  const tidyCommand = useAtomCommand(memoryEnvironment.tidy, { reportFailure: false });
  const runScheduledNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    reportFailure: false,
  });
  const removeQuiet = useAtomCommand(memoryEnvironment.removeQuiet, { reportFailure: false });
  const restoreQuiet = useAtomCommand(memoryEnvironment.restoreQuiet, { reportFailure: false });
  const action = useMemoryAction();
  const [optimisticNightly, setOptimisticNightly] = useState<{
    readonly enabled: boolean;
    readonly over: MemoryListResult | null;
  } | null>(null);
  const [selectedTab, setSelectedTab] = useState<NoteTab | null>(null);
  const [filterQuery, setFilterQuery] = useState("");
  const [watchingTidyThreadId, setWatchingTidyThreadId] = useState<ThreadId | null>(null);
  const refreshedTidyThreadRef = useRef<ThreadId | null>(null);
  const tidyShell = useQuietThreadShell(
    watchingTidyThreadId === null ? null : scopeThreadRef(environmentId, watchingTidyThreadId),
  );
  const tidyShellStatus = tidyShell?.latestRun?.status ?? null;
  const refreshList = listQuery.refresh;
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
    refreshList();
  }, [watchingTidyThreadId, tidyShellStatus, refreshList]);

  const consolidates = scope?.consolidationTaskId !== undefined;
  const nightlyChecked =
    optimisticNightly !== null && optimisticNightly.over === listQuery.data
      ? optimisticNightly.enabled
      : consolidates;
  const title = scope
    ? scope.scope === "global"
      ? gt`Everywhere`
      : memoryScopeLabel(scope, messages)
    : gt`Memory`;

  if (!scope) {
    return (
      <MemoryPage title={title}>
        {listQuery.data === null ? (
          listQuery.error ? (
            <SettingsSection footer={listQuery.error}>
              <View className="p-4">
                <Button label={gt`Try again`} tone="secondary" onPress={listQuery.refresh} />
              </View>
            </SettingsSection>
          ) : (
            <Text className="px-2 text-sm text-foreground-muted">
              <T>Loading memory…</T>
            </Text>
          )
        ) : (
          <EmptyState
            variant="plain"
            title={gt`Memory folder not found`}
            detail={gt`This repository may have been removed or moved to another remote.`}
          />
        )}
      </MemoryPage>
    );
  }

  const stats = memoryScopeStats(scope);
  const { preferences, facts } = splitScopeNotes(scope.notes);
  const activeTab: NoteTab =
    selectedTab ?? (preferences.length > 0 || facts.length === 0 ? "preferences" : "facts");
  const tabNotes = activeTab === "preferences" ? preferences : facts;
  const trimmedFilter = filterQuery.trim().toLowerCase();
  const shownNotes =
    trimmedFilter.length === 0
      ? tabNotes
      : tabNotes.filter((note) =>
          `${note.title} ${note.description} ${note.name}`.toLowerCase().includes(trimmedFilter),
        );
  const projectId = memoryConsolidationProjectId(scope, selectedProjectIds ?? null);
  const tidyOffered = offersMemoryTidy(presentation?.serverConfig);
  const useMemoryTidyRpc = tidyOffered && canTidyRpc;
  const useScheduledRunNow =
    !tidyOffered && scope.consolidationTaskId !== undefined && canRunScheduledNow;
  const canTidyNow = projectId !== undefined && (useMemoryTidyRpc || useScheduledRunNow);
  const task: ScheduledTask | undefined =
    scope.consolidationTaskId === undefined
      ? undefined
      : tasksQuery.data?.tasks.find((candidate) => candidate.id === scope.consolidationTaskId);

  const totalSize = formatSize(stats.bytes, locale, messages);
  const tabSize = formatSize(memoryNotesTotalBytes(tabNotes), locale, messages);
  const indexSize = formatSize(stats.indexBytes, locale, messages);
  const indexCap = formatSize(MEMORY_INDEX_MAX_BYTES, locale, messages);
  const formatRunTime = (at: string) =>
    new Date(at).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...hourCycleOption(is24Hour),
    });

  const openNote = (name?: string) =>
    navigation.navigate("SettingsMemoryNote", {
      environmentId,
      scope: scope.scope,
      ...(name === undefined ? {} : { name }),
      ...(selectedProjectIds === undefined ? {} : { selectedProjectIds }),
    });

  const triggerTidyNow = async () => {
    if (projectId === undefined || action.busy) return;
    let threadId: ThreadId | null = null;
    if (useMemoryTidyRpc) {
      const result = await action.run(gt`Could not start memory tidying`, () =>
        tidyCommand({ environmentId, input: { projectId } }),
      );
      if (result === null) return;
      if (result.threadId === null) {
        Dialog.alert(
          gt`Could not start memory tidying`,
          gt`Could not start a tidying thread right now.`,
        );
        return;
      }
      threadId = result.threadId;
    } else if (useScheduledRunNow && scope.consolidationTaskId !== undefined) {
      const taskId = scope.consolidationTaskId;
      const result = await action.run(gt`Could not start memory tidying`, () =>
        runScheduledNow({ environmentId, input: { id: taskId } }),
      );
      if (result === null) return;
      if (result.task.lastRunStatus === "failed") {
        Dialog.alert(
          gt`Could not start memory tidying`,
          result.task.lastRunError ?? gt`Could not start a tidying thread right now.`,
        );
        return;
      }
      threadId = result.threadId ?? result.task.threadId ?? null;
    } else {
      return;
    }
    if (threadId !== null) {
      refreshedTidyThreadRef.current = null;
      setWatchingTidyThreadId(threadId);
      if (navigation.isFocused()) {
        selectDetail({
          name: "Thread",
          params: { environmentId: String(environmentId), threadId: String(threadId) },
        });
      }
    } else if (navigation.isFocused()) {
      Dialog.alert(
        gt`Tidying memory`,
        gt`An agent is checking notes for duplicates and stale facts.`,
      );
    }
  };

  const forgetFolder = () => {
    const targets = [...scope.notes];
    Dialog.confirm({
      title: gt`Forget all notes in ${{ scope: title }}?`,
      message: gt`${plural(
        { count: targets.length },
        {
          one: part`This note moves to Recently deleted, where you can still restore it.`,
          other: part`All ${{ count: targets.length }} notes move to Recently deleted, where you can still restore them.`,
        },
      )}`,
      confirmText: gt`Forget all`,
      destructive: true,
      onConfirm: () => {
        if (action.busy || targets.length === 0) return;
        void action
          .run(gt`Could not forget notes`, async () => {
            let outcome: AtomCommandResult<unknown, unknown> | null = null;
            for (const note of targets) {
              const res = await removeQuiet({
                environmentId,
                input: { scope: scope.scope, name: note.name },
              });
              if (res._tag === "Failure" && outcome?._tag !== "Failure") outcome = res;
              else if (outcome === null) outcome = res;
            }
            listQuery.refresh();
            return outcome!;
          })
          .catch(() => undefined);
      },
    });
  };

  const restorableDeleted = scope.deleted.filter(
    (note): note is MemoryNoteSummary & { readonly latestRevisionId: string } =>
      note.latestRevisionId !== undefined,
  );

  const restoreAllDeleted = () => {
    if (action.busy || restorableDeleted.length === 0) return;
    const targets = [...restorableDeleted];
    void action
      .run(gt`Could not restore notes`, async () => {
        let outcome: AtomCommandResult<unknown, unknown> | null = null;
        for (const note of targets) {
          const res = await restoreQuiet({
            environmentId,
            input: {
              scope: scope.scope,
              name: note.name,
              revisionId: note.latestRevisionId,
              onlyIfDeleted: true,
            },
          });
          if (res._tag === "Failure" && outcome?._tag !== "Failure") outcome = res;
          else if (outcome === null) outcome = res;
        }
        listQuery.refresh();
        return outcome!;
      })
      .catch(() => undefined);
  };

  const configuredSchedule = describeTidySchedule(task, locale, is24Hour, messages, gt);
  const nightlySubtitle = task?.lastRunAt
    ? task.lastRunStatus === "failed"
      ? configuredSchedule !== null
        ? gt`${{ schedule: configuredSchedule }} · Last run failed (${{ when: formatRunTime(task.lastRunAt) }})`
        : gt`Last run failed (${{ when: formatRunTime(task.lastRunAt) }})`
      : configuredSchedule !== null
        ? gt`${{ schedule: configuredSchedule }} · Last tidied ${{ when: formatRunTime(task.lastRunAt) }}`
        : gt`Last tidied ${{ when: formatRunTime(task.lastRunAt) }}`
    : configuredSchedule !== null
      ? gt`${{ schedule: configuredSchedule }} on the project's default model.`
      : gt`Merges duplicate notes and fixes or drops stale facts on the project's default model.`;

  const moreMenu: AppBarMenu = {
    title: gt`More`,
    icon: "ellipsis.circle",
    items: [
      ...(canWrite
        ? [
            {
              id: "add",
              title: gt`Add note manually`,
              icon: "plus",
              onPress: () => openNote(),
            },
          ]
        : []),
      ...(listQuery.data?.directory
        ? [
            {
              id: "copy-dir",
              title: gt`Copy folder path`,
              icon: "doc.on.doc",
              onPress: () => void Clipboard.setStringAsync(listQuery.data!.directory),
            },
          ]
        : []),
      ...(canWrite && !stats.isGlobal && !stats.isActive && scope.notes.length > 0
        ? [
            {
              id: "forget",
              title: gt`Forget all notes in folder…`,
              icon: "trash",
              destructive: true,
              onPress: forgetFolder,
            },
          ]
        : []),
    ],
  };

  return (
    <MemoryPage
      title={title}
      menus={moreMenu.items.length > 0 ? [moreMenu] : undefined}
      search={
        scope.notes.length > 6
          ? {
              value: filterQuery,
              onChangeText: setFilterQuery,
              onClear: () => setFilterQuery(""),
              placeholder: gt`Filter notes…`,
              mode: "collapsible",
            }
          : undefined
      }
    >
      <Text className="px-2 text-xs text-foreground-muted">
        {[
          gt`${plural({ count: stats.totalNotes }, { one: part`${{ count: stats.totalNotes }} note`, other: part`${{ count: stats.totalNotes }} notes` })}`,
          ...(totalSize !== null ? [totalSize] : []),
          ...(stats.isGlobal ? [gt`All projects`] : !stats.isActive ? [gt`No active project`] : []),
        ].join(" · ")}
      </Text>

      {projectId !== undefined ? (
        <SettingsSection title={gt`Automatic tidying`}>
          <SettingsSwitchRow
            icon="moon"
            label={gt`Tidy memory nightly`}
            subtitle={nightlySubtitle}
            value={nightlyChecked}
            disabled={!canConsolidate || action.busy}
            onValueChange={(enabled) => {
              setOptimisticNightly({ enabled, over: listQuery.data });
              void action
                .run(gt`Could not change nightly tidying`, () =>
                  setConsolidation({ environmentId, input: { projectId, enabled } }),
                )
                .then((result) => {
                  if (result === null) setOptimisticNightly(null);
                });
            }}
          />
          {canTidyNow ? (
            <ListActionRow
              icon="arrow.clockwise"
              label={gt`Tidy now`}
              description={gt`Start an agent thread now to merge duplicates and verify facts.`}
              disabled={action.busy}
              onPress={() => void triggerTidyNow()}
            />
          ) : null}
        </SettingsSection>
      ) : null}

      {stats.indexOmitted > 0 ? (
        <SettingsSection>
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-oni-medium text-warning">
              <T>Turn index is full</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {indexSize !== null && indexCap !== null
                ? gt`${plural(
                    { omitted: stats.indexOmitted },
                    {
                      one: part`${{ omitted: stats.indexOmitted }} note does not fit in the ${{ used: indexSize }} / ${{ cap: indexCap }} turn index (still searchable).`,
                      other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the ${{ used: indexSize }} / ${{ cap: indexCap }} turn index (still searchable).`,
                    },
                  )}`
                : gt`${plural(
                    { omitted: stats.indexOmitted },
                    {
                      one: part`${{ omitted: stats.indexOmitted }} note does not fit in the turn index (still searchable).`,
                      other: part`${{ omitted: stats.indexOmitted }} notes do not fit in the turn index (still searchable).`,
                    },
                  )}`}
            </Text>
          </View>
        </SettingsSection>
      ) : null}

      <SegmentedControl
        role="tab"
        selected={activeTab}
        onSelect={setSelectedTab}
        options={[
          {
            value: "preferences",
            label: gt`Preferences (${{ count: preferences.length }})`,
          },
          {
            value: "facts",
            label: gt`Facts (${{ count: facts.length }})`,
          },
        ]}
      />

      <SettingsSection
        title={
          tabSize !== null && tabNotes.length > 0
            ? `${activeTab === "preferences" ? gt`Preferences` : gt`Facts`} · ${tabSize}`
            : activeTab === "preferences"
              ? gt`Preferences`
              : gt`Facts`
        }
      >
        {shownNotes.length === 0 ? (
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-oni-medium text-foreground">
              {trimmedFilter.length > 0
                ? gt`No notes match this filter`
                : activeTab === "preferences"
                  ? gt`No preferences saved yet`
                  : gt`No facts saved yet`}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {trimmedFilter.length > 0
                ? gt`Try clearing the filter or switching tabs.`
                : activeTab === "preferences"
                  ? gt`Preferences record how you want agents to work and corrections you gave them.`
                  : gt`Facts capture repository quirks and references agents re-check when needed.`}
            </Text>
          </View>
        ) : (
          shownNotes.map((note) => (
            <MemoryNoteRow key={note.name} note={note} onPress={() => openNote(note.name)} />
          ))
        )}
      </SettingsSection>

      {scope.deleted.length > 0 ? (
        <SettingsSection
          title={gt`Recently deleted (${{ count: scope.deleted.length }})`}
          footer={gt`Open a deleted note to restore it or delete it forever.`}
        >
          {scope.deleted.map((note) => (
            <MemoryNoteRow
              key={note.name}
              note={note}
              deleted
              onPress={() => openNote(note.name)}
            />
          ))}
          {canRestore && restorableDeleted.length > 1 ? (
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Restore all`}
              disabled={action.busy}
              onPress={restoreAllDeleted}
            />
          ) : null}
        </SettingsSection>
      ) : null}
    </MemoryPage>
  );
}

function MemoryNoteRow(props: {
  readonly note: MemoryNoteSummary;
  readonly scopeLabel?: string;
  readonly deleted?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { note } = props;
  const size = formatSize(note.sizeBytes, locale, messages);
  const meta = [
    ...(props.scopeLabel ? [props.scopeLabel] : []),
    ...(size !== null ? [size] : []),
    ...(note.confirmed ? [gt({ context: "memory note state" })`Confirmed`] : []),
  ].join(" · ");
  return (
    <ListRow
      icon={props.deleted ? "trash" : note.confirmed ? "checkmark.circle" : "doc.text"}
      label={note.title.trim() || note.name}
      description={note.description || undefined}
      meta={
        meta.length > 0 ? (
          <Text textRole="footnote" className="text-foreground-muted">
            {meta}
          </Text>
        ) : undefined
      }
      onPress={props.onPress}
    />
  );
}

interface NoteDraft {
  readonly type: MemoryNoteType;
  readonly title: string;
  readonly description: string;
  readonly body: string;
}

const EMPTY_DRAFT: NoteDraft = { type: "feedback", title: "", description: "", body: "" };

function draftOf(note: MemoryNote): NoteDraft {
  return { type: note.type, title: note.title, description: note.description, body: note.body };
}

function NoteField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled: boolean;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly borderTop?: boolean;
}) {
  return (
    <View
      className={
        props.borderTop ? "gap-2 border-t border-border-subtle px-4 py-3" : "gap-2 px-4 py-3"
      }
    >
      {/* The input reads its own label; this one is for sighted users. */}
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="text-sm text-foreground-muted"
      >
        {props.label}
      </Text>
      <TextInput
        accessibilityLabel={props.label}
        value={props.value}
        onChangeText={props.onChange}
        readOnly={props.disabled}
        multiline={props.multiline}
        scrollEnabled={props.multiline}
        textAlignVertical={props.multiline ? "top" : "center"}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        className={
          props.multiline
            ? "max-h-72 min-h-32 font-sans text-base text-foreground"
            : "min-h-8 font-sans text-base text-foreground"
        }
      />
    </View>
  );
}

function revisionOpLabel(op: MemoryRevisionOp, gt: ReturnType<typeof useGT>): string {
  switch (op) {
    case "save":
      return gt`Before a save`;
    case "update":
      return gt`Before an edit`;
    case "delete":
      return gt`Before it was deleted`;
    case "restore":
      return gt`Before a restore`;
    case "import":
      return gt`Before an import`;
    case "confirm":
      return gt`Before confirming`;
  }
}

function useOriginThreadInfo(environmentId: EnvironmentId, threadId: ThreadId | undefined) {
  const shell = useQuietThreadShell(threadId === undefined ? null : { environmentId, threadId });
  const lookup = useEnvironmentQuery(
    threadId !== undefined && shell === null
      ? orchestrationEnvironment.threadLinkMetadata({
          environmentId,
          input: { threadIds: [threadId] },
        })
      : null,
  );
  if (threadId === undefined) return null;
  const metadata = lookup.data?.[threadId];
  const title = shell?.title?.trim() || metadata?.title?.trim() || null;
  if (title === null) return null;
  const archived = (shell !== null && shell.archivedAt !== null) || metadata?.archived === true;
  return { threadId, title, archived };
}

function OriginThreadRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly archived: boolean;
}) {
  const gt = useGT();
  const selectDetail = useSelectWorkspaceDetail();
  return (
    <ListRow
      icon="bubble.left"
      label={props.archived ? gt`${{ title: props.title }} (archived)` : props.title}
      description={gt`Origin thread`}
      onPress={() =>
        selectDetail({
          name: "Thread",
          params: {
            environmentId: String(props.environmentId),
            threadId: String(props.threadId),
          },
        })
      }
    />
  );
}

export function SettingsMemoryNoteRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeId;
  readonly name?: string;
  readonly selectedProjectIds?: ReadonlyArray<ProjectId>;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const selectDetail = useSelectWorkspaceDetail();
  const locale = useFormattingLocale();
  const is24Hour = useSystem24HourClock();
  const { nativeTextStyle } = useMarkdownPreviewStyles();
  const { environmentId, scope, name, selectedProjectIds } = route.params;
  const list = useEnvironmentQuery(memoryEnvironment.list({ environmentId, input: {} }));
  const read = useEnvironmentQuery(
    name === undefined ? null : memoryEnvironment.note({ environmentId, input: { scope, name } }),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canWrite = useAtomValue(memoryEnvironment.write.permissionAtom(environmentId));
  const canRemove = useAtomValue(memoryEnvironment.remove.permissionAtom(environmentId));
  const canRestore = useAtomValue(memoryEnvironment.restore.permissionAtom(environmentId));
  const canPurge = useAtomValue(memoryEnvironment.purge.permissionAtom(environmentId));
  const canConfirm = useAtomValue(memoryEnvironment.confirm.permissionAtom(environmentId));
  const canPromote = useAtomValue(memoryEnvironment.promote.permissionAtom(environmentId));
  const write = useAtomCommand(memoryEnvironment.write, { reportFailure: false });
  const remove = useAtomCommand(memoryEnvironment.remove, { reportFailure: false });
  const restore = useAtomCommand(memoryEnvironment.restore, { reportFailure: false });
  const purge = useAtomCommand(memoryEnvironment.purge, { reportFailure: false });
  const confirm = useAtomCommand(memoryEnvironment.confirm, { reportFailure: false });
  const promote = useAtomCommand(memoryEnvironment.promote, { reportFailure: false });
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const projects = useProjects();
  const action = useMemoryAction();

  const [mode, setMode] = useState<NoteMode>(name === undefined ? "edit" : "read");
  const [askText, setAskText] = useState("");
  const [asking, setAsking] = useState(false);
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [written, setWritten] = useState<{
    readonly draft: NoteDraft;
    readonly over: MemoryReadResult | null;
  } | null>(null);
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(null);

  const scopeSummary = list.data?.scopes.find((entry) => entry.scope === scope);
  const loaded = read.data;
  const rawNote = loaded?.note;
  const note =
    rawNote !== undefined && written !== null && written.over === loaded
      ? {
          ...rawNote,
          type: written.draft.type,
          title: written.draft.title,
          description: written.draft.description,
          body: written.draft.body,
        }
      : rawNote;
  const originThread = useOriginThreadInfo(environmentId, note?.originThreadId);
  const live = name === undefined || loaded?.live === true;
  const revisionQuery = useEnvironmentQuery(
    mode === "history" && name !== undefined && selectedRevisionId !== null
      ? memoryEnvironment.note({
          environmentId,
          input: { scope, name, revisionId: selectedRevisionId },
        })
      : null,
  );
  const shown =
    draft ??
    (written !== null && written.over === loaded
      ? written.draft
      : note
        ? draftOf(note)
        : EMPTY_DRAFT);
  const dirty = draft !== null;
  const editable = canWrite && live && !action.busy;
  const edit = (patch: Partial<NoteDraft>) => setDraft({ ...shown, ...patch });
  const leave = () => {
    if (navigation.isFocused()) {
      leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsMemory");
    }
  };
  const formatTime = (at: string) =>
    new Date(at).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...hourCycleOption(is24Hour),
    });

  const save = async () => {
    const result = await action.run(gt`Could not save note`, () =>
      write({
        environmentId,
        input: {
          scope,
          ...(name === undefined ? {} : { name }),
          type: shown.type,
          title: shown.title.trim(),
          description: shown.description.trim(),
          body: shown.body,
        },
      }),
    );
    if (result === null) return;
    setWritten({
      draft: { ...shown, title: shown.title.trim(), description: shown.description.trim() },
      over: loaded,
    });
    setDraft(null);
    if (name === undefined) leave();
    else setMode("read");
  };

  const restoreRevision = async (noteName: string, revisionId: string) => {
    const result = await action.run(gt`Could not restore note`, () =>
      restore({
        environmentId,
        input: { scope, name: noteName, revisionId, ...(!live ? { onlyIfDeleted: true } : {}) },
      }),
    );
    if (result !== null) {
      setDraft(null);
      setMode("read");
    }
  };

  const targetProjectId = scopeSummary
    ? memoryConsolidationProjectId(scopeSummary, selectedProjectIds ?? null)
    : undefined;
  const canAskOnicode =
    live &&
    canOperate &&
    note !== undefined &&
    scopeSummary !== undefined &&
    (scope === "global" || targetProjectId !== undefined);

  const runAskOnicode = async () => {
    if (!canAskOnicode || !note || !scopeSummary) return;
    let projectId = targetProjectId;
    if (projectId === undefined && scope === "global") {
      projectId = selectedProjectIds?.[0];
      if (projectId === undefined) {
        const scratch = await action.run(gt`Could not start thread`, () =>
          openScratch({ environmentId, input: {} }),
        );
        if (scratch === null) return;
        projectId = scratch.id;
      }
    }
    if (projectId === undefined) {
      if (navigation.isFocused()) {
        Dialog.alert(
          gt`No project available`,
          gt`Open a project on this environment first so Onicode can edit this note.`,
        );
      }
      return;
    }
    try {
      await waitForComposerDraftsLoaded();
    } catch {
      if (navigation.isFocused()) {
        Dialog.alert(gt`Could not open thread`, gt`Drafts could not be loaded.`);
      }
      return;
    }
    const prompt = buildAskOnicodeMemoryPrompt({
      scope: scopeSummary,
      note,
      instruction: askText,
    });
    const draftId = createNewTaskDraft({ environmentId, projectId });
    setComposerDraftText(draftId, prompt);
    if (!navigation.isFocused()) return;
    selectDetail({
      name: "Thread",
      params: {
        draft: {
          environmentId,
          projectId,
          title: gt`Update memory`,
          draftId,
        },
      },
    });
  };

  const askOnicode = () => {
    if (!canAskOnicode || !note || !scopeSummary || action.busy || asking) return;
    setAsking(true);
    void runAskOnicode().finally(() => {
      setAsking(false);
    });
  };

  const title =
    name === undefined
      ? gt`New note`
      : mode === "history"
        ? gt`History`
        : note?.title.trim() || name || gt({ context: "settings page title" })`Memory note`;
  const scopeLabel = scopeSummary ? memoryScopeLabel(scopeSummary, messages) : null;
  const promoteTargets: ReadonlyArray<ProjectId | undefined> =
    scope === "global"
      ? [undefined]
      : (scopeSummary?.projectIds ?? []).filter(
          (id) => selectedProjectIds === undefined || selectedProjectIds.includes(id),
        );
  const projectTitle = (id: ProjectId) =>
    projects.find((project) => project.environmentId === environmentId && project.id === id)
      ?.title ?? id;

  if (name !== undefined && !loaded) {
    return (
      <MemoryPage title={title}>
        {read.error ? (
          <SettingsSection footer={read.error}>
            <View className="p-4">
              <Button label={gt`Try again`} tone="secondary" onPress={read.refresh} />
            </View>
          </SettingsSection>
        ) : null}
      </MemoryPage>
    );
  }

  const confirmPromote = (projectId: ProjectId | undefined) =>
    Dialog.confirm({
      title: gt`Move to instructions?`,
      message:
        projectId === undefined
          ? gt`The note becomes an instruction and leaves memory. You can restore it from Deleted.`
          : gt`The note becomes an instruction of ${{ project: projectTitle(projectId) }} and leaves memory. You can restore it from Deleted.`,
      confirmText: gt`Move`,
      onConfirm: () =>
        void action
          .run(gt`Could not move note`, () =>
            promote({
              environmentId,
              input: {
                scope,
                name: name!,
                ...(projectId === undefined ? {} : { projectId }),
              },
            }),
          )
          .then((result) => {
            if (result !== null) leave();
          }),
    });

  const overflowMenu: AppBarMenu | undefined =
    name !== undefined && note && mode === "read" && live
      ? {
          title: gt`More`,
          icon: "ellipsis.circle",
          items: [
            ...(list.data?.promoteAvailable && canPromote
              ? promoteTargets.map((projectId) => ({
                  id: `promote:${projectId ?? "env"}`,
                  title:
                    promoteTargets.length > 1 && projectId !== undefined
                      ? gt`Move to ${{ project: projectTitle(projectId) }}`
                      : gt`Move to instructions…`,
                  icon: "text.alignleft",
                  onPress: () => confirmPromote(projectId),
                }))
              : []),
            ...(loaded && loaded.revisions.length > 0
              ? [
                  {
                    id: "history",
                    title: gt`History (${{ count: loaded.revisions.length }})`,
                    icon: "clock",
                    onPress: () => {
                      setSelectedRevisionId(loaded.revisions[0]?.id ?? null);
                      setMode("history");
                    },
                  },
                ]
              : []),
            ...(canWrite
              ? [
                  {
                    id: "edit",
                    title: gt`Edit manually`,
                    icon: "square.and.pencil",
                    onPress: () => setMode("edit"),
                  },
                ]
              : []),
            ...(canRemove
              ? [
                  {
                    id: "delete",
                    title: gt`Delete note`,
                    icon: "trash",
                    destructive: true,
                    onPress: () =>
                      void action
                        .run(gt`Could not delete note`, () =>
                          remove({ environmentId, input: { scope, name } }),
                        )
                        .then((result) => {
                          if (result !== null) setDraft(null);
                        }),
                  },
                ]
              : []),
          ],
        }
      : undefined;

  if (mode === "history" && name !== undefined && loaded) {
    const previewNote = revisionQuery.data?.note;
    return (
      <MemoryPage title={title}>
        <SettingsSection
          title={gt`Versions`}
          footer={gt`Restoring a version keeps the current one in history.`}
        >
          {loaded.revisions.map((revision: MemoryRevision, index) => (
            <ListChoiceRow
              key={revision.id}
              label={revision.title.trim() || name}
              description={`${revisionOpLabel(revision.op, gt)} · ${formatTime(revision.at)}`}
              selected={selectedRevisionId === revision.id}
              separated={index > 0}
              onPress={() => setSelectedRevisionId(revision.id)}
            />
          ))}
        </SettingsSection>
        {previewNote ? (
          <SettingsSection title={gt`Preview`}>
            <View className="gap-2 px-4 py-3">
              {previewNote.description ? (
                <Text className="text-sm text-foreground-muted">{previewNote.description}</Text>
              ) : null}
              <SelectableMarkdownText
                markdown={previewNote.body}
                textStyle={nativeTextStyle}
                onLinkPress={(url) => {
                  if (/^https?:/i.test(url)) void Linking.openURL(url);
                }}
              />
            </View>
          </SettingsSection>
        ) : revisionQuery.error ? (
          <SettingsSection title={gt`Preview`} footer={revisionQuery.error}>
            <View className="p-4">
              <Button label={gt`Try again`} tone="secondary" onPress={revisionQuery.refresh} />
            </View>
          </SettingsSection>
        ) : null}
        <View className="flex-row justify-end gap-2 px-1">
          <Button
            label={gt`Back to note`}
            tone="secondary"
            size="compact"
            onPress={() => setMode("read")}
          />
          {canRestore && selectedRevisionId !== null ? (
            <Button
              label={gt`Restore this version`}
              tone="primary"
              size="compact"
              loading={action.busy}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Restore this version?`,
                  confirmText: gt`Restore`,
                  onConfirm: () => void restoreRevision(name, selectedRevisionId),
                })
              }
            />
          ) : null}
        </View>
      </MemoryPage>
    );
  }

  if (mode === "edit") {
    return (
      <MemoryPage title={title}>
        {scopeLabel ? (
          <Text className="px-2 text-sm text-foreground-muted">{scopeLabel}</Text>
        ) : null}
        <SettingsSection title={gt({ context: "memory note fields" })`Note`}>
          <NoteField
            label={gt`Title`}
            value={shown.title}
            onChange={(value) => edit({ title: value })}
            disabled={!editable}
          />
          <NoteField
            label={gt`Description`}
            value={shown.description}
            onChange={(value) => edit({ description: value })}
            disabled={!editable}
            placeholder={gt`One line that tells an agent when this note matters`}
            borderTop
          />
          <NoteField
            label={gt({ context: "memory note body" })`Body`}
            value={shown.body}
            onChange={(value) => edit({ body: value })}
            disabled={!editable}
            multiline
            borderTop
          />
        </SettingsSection>
        <SettingsSection title={gt({ context: "memory note type" })`Type`}>
          {NOTE_TYPES.map((type, index) => (
            <ListChoiceRow
              key={type}
              label={memoryNoteTypeLabel(type, messages)}
              selected={shown.type === type}
              separated={index > 0}
              disabled={!editable}
              onPress={() => edit({ type })}
            />
          ))}
        </SettingsSection>
        <View className="flex-row justify-end gap-2 px-1">
          <Button
            label={gt`Cancel`}
            tone="secondary"
            size="compact"
            disabled={action.busy}
            onPress={() => {
              setDraft(null);
              if (name === undefined) leave();
              else setMode("read");
            }}
          />
          <Button
            label={gt({ context: "verb, saves a memory note" })`Save`}
            tone="primary"
            size="compact"
            loading={action.busy}
            disabled={
              !editable || !dirty || shown.title.trim() === "" || shown.description.trim() === ""
            }
            onPress={() => void save()}
          />
        </View>
      </MemoryPage>
    );
  }

  const sizeLabel = note ? formatSize(noteTextBytes(note), locale, messages) : null;
  const preference = note !== undefined && isPreferenceMemoryType(note.type);

  return (
    <MemoryPage
      title={title}
      menus={overflowMenu && overflowMenu.items.length > 0 ? [overflowMenu] : undefined}
    >
      {note ? (
        <>
          <Text selectable className="px-2 text-xs text-foreground-muted">
            {[
              preference ? gt`Preference` : gt`Fact`,
              sizeLabel,
              memoryNoteTypeLabel(note.type, messages),
              scopeLabel,
              note.updatedAt ? formatTime(note.updatedAt) : null,
              note.writer !== "agent" ? memoryWriterLabel(note.writer, messages) : null,
              live ? null : gt({ context: "memory note state" })`Deleted`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>

          <SettingsSection>
            <View className="gap-3 px-4 py-3.5">
              {note.description.trim().length > 0 ? (
                <Text className="text-sm text-foreground-muted">{note.description}</Text>
              ) : null}
              {note.body.trim().length > 0 ? (
                <SelectableMarkdownText
                  markdown={note.body}
                  textStyle={nativeTextStyle}
                  onLinkPress={(url) => {
                    if (/^https?:/i.test(url)) void Linking.openURL(url);
                  }}
                />
              ) : (
                <Text className="text-sm text-foreground-muted">
                  <T>This note has no body beyond its summary description.</T>
                </Text>
              )}
            </View>
          </SettingsSection>

          {canAskOnicode ? (
            <SettingsSection title={gt`Ask Onicode to update`}>
              <NoteField
                label={gt`What should change?`}
                value={askText}
                onChange={setAskText}
                disabled={action.busy || asking}
                placeholder={gt`e.g. Update this fact, verify it, or forget it…`}
              />
              <View className="flex-row justify-end border-t border-border-subtle px-4 py-2.5">
                <Button
                  label={gt`Ask Onicode`}
                  tone="primary"
                  size="compact"
                  disabled={action.busy || asking}
                  loading={action.busy || asking}
                  onPress={askOnicode}
                />
              </View>
            </SettingsSection>
          ) : null}

          {live ? (
            (preference && name !== undefined) || originThread !== null ? (
              <SettingsSection>
                {preference && name !== undefined ? (
                  <ListActionRow
                    icon="checkmark.circle"
                    label={note.confirmed ? gt`Confirmed` : gt`Looks right`}
                    description={
                      note.confirmed
                        ? gt`Tap to remove confirmation.`
                        : gt`Mark that you checked this preference.`
                    }
                    disabled={!canConfirm || action.busy}
                    onPress={() =>
                      void action.run(gt`Could not change note`, () =>
                        confirm({
                          environmentId,
                          input: { scope, name, confirmed: note.confirmed !== true },
                        }),
                      )
                    }
                  />
                ) : null}
                {originThread !== null ? (
                  <OriginThreadRow
                    environmentId={environmentId}
                    threadId={originThread.threadId}
                    title={originThread.title}
                    archived={originThread.archived}
                  />
                ) : null}
              </SettingsSection>
            ) : null
          ) : name !== undefined ? (
            <SettingsSection>
              <ListActionRow
                icon="arrow.uturn.backward"
                label={gt`Restore`}
                disabled={!canRestore || action.busy || loaded?.revisions[0] === undefined}
                onPress={() => {
                  const newest = loaded?.revisions[0];
                  if (newest) void restoreRevision(name, newest.id);
                }}
              />
              {loaded && loaded.revisions.length > 1 ? (
                <ListActionRow
                  icon="clock"
                  label={gt`History (${{ count: loaded.revisions.length }})`}
                  onPress={() => {
                    setSelectedRevisionId(loaded.revisions[0]?.id ?? null);
                    setMode("history");
                  }}
                />
              ) : null}
              <ListActionRow
                icon="trash"
                tone="danger"
                label={gt`Delete forever`}
                disabled={!canPurge || action.busy}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Delete this note forever?`,
                    message: gt`The note and all of its history are removed. This cannot be undone.`,
                    confirmText: gt`Delete forever`,
                    destructive: true,
                    onConfirm: () =>
                      void action
                        .run(gt`Could not delete note`, () =>
                          purge({ environmentId, input: { scope, name } }),
                        )
                        .then((result) => {
                          if (result !== null) leave();
                        }),
                  })
                }
              />
            </SettingsSection>
          ) : null}
        </>
      ) : null}
    </MemoryPage>
  );
}
