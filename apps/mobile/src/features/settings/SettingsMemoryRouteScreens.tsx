import { useAtomValue } from "@effect/atom-react";
import { formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  buildAskOnicodeMemoryPrompt,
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
  type MemoryScopeId,
  type ProjectId,
  type ScheduledTask,
  type ThreadId,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu, AppBarSearch } from "../../components/ui/AppBar.types";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useQuietThreadShell } from "../../state/entities";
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
import { hourCycleOption } from "../threads/messageTimestamp";
import { useSystem24HourClock } from "../threads/useMessageTimeFormatter";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import {
  formatScheduledRunTime,
  formatScheduledTaskInterval,
  formatScheduledTimeOfDay,
} from "./scheduledTaskPresentation";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const SEARCH_NOTES_INITIAL_LIMIT = 30;
type NoteTab = "preferences" | "facts";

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
      <Text className="px-2 text-xs text-foreground-muted">
        <T>
          Read-only view of what Onicode remembers. Ask Onicode in a thread for that repository (or
          any thread for Everywhere) to update or forget a note.
        </T>
      </Text>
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
  // When filtered to a specific project, still surface its scope with 0 notes so nightly tidying stays reachable.
  const activeScopes =
    projectIds === null
      ? partition.active
      : [
          ...partition.active,
          ...scopes
            .filter(
              (scope) =>
                scope.scope !== "global" &&
                (scope.projectIds ?? []).some((projectId) => projectIds.has(projectId)) &&
                !partition.active.some((entry) => entry.scope.scope === scope.scope),
            )
            .map(memoryScopeStats),
        ];
  const trimmedQuery = props.searchQuery.trim();
  const isSearching = trimmedQuery.length > 0;
  const searchResults = isSearching
    ? searchMemoryScopes(scopes, trimmedQuery, messages, {
        includeEmptyActive: projectIds !== null,
      })
    : null;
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
    ...(totalSize !== null && partition.totalNotes > 0 ? [totalSize] : []),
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
                scopeLabel={
                  scope.scope === "global" ? gt`Everywhere` : memoryScopeLabel(scope, messages)
                }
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
        {activeScopes.length === 0 ? (
          <View className="gap-1 px-4 py-3">
            <Text className="text-base font-oni-medium text-foreground">
              <T>No repository notes yet</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              <T>Agents save notes here as they learn your preferences and repositories.</T>
            </Text>
          </View>
        ) : (
          activeScopes.map((stats) => (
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
      <Text selectable className="px-2 text-xs text-foreground-muted">
        {props.labelled ? (
          <T>
            <Var>{label}</Var>: Stored in <Var>{query.data.directory}</Var>
          </T>
        ) : (
          <T>
            Stored in <Var>{query.data.directory}</Var>
          </T>
        )}
      </Text>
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
    ...(stats.totalNotes > 0
      ? [
          ...(stats.preferenceCount > 0
            ? [
                gt`${plural({ count: stats.preferenceCount }, { one: part`${{ count: stats.preferenceCount }} preference`, other: part`${{ count: stats.preferenceCount }} preferences` })}`,
              ]
            : []),
          ...(stats.factCount > 0
            ? [
                gt`${plural({ count: stats.factCount }, { one: part`${{ count: stats.factCount }} fact`, other: part`${{ count: stats.factCount }} facts` })}`,
              ]
            : []),
        ]
      : [gt`No notes yet`]),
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
        <T>Stored memory folders with no active project on this environment.</T>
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

  const openNote = (name: string) =>
    navigation.navigate("SettingsMemoryNote", {
      environmentId,
      scope: scope.scope,
      name,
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

  return (
    <MemoryPage
      title={title}
      search={
        scope.notes.length > 6 || filterQuery.length > 0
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
          ...(totalSize !== null && stats.totalNotes > 0 ? [totalSize] : []),
          ...(stats.isGlobal
            ? [gt`Shared across every project`]
            : !stats.isActive
              ? [gt`No active project`]
              : []),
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
        {...(presentation?.serverConfig?.profileId !== undefined
          ? {
              footer: String(scope.scope).startsWith("repo:local:")
                ? gt`Local to this checkout only. Bind this repository to sync notes across machines.`
                : gt`Synced across machines in your profile.`,
            }
          : {})}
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

      {listQuery.data !== null ? (
        <Text selectable className="px-2 text-xs text-foreground-muted">
          <T>
            Stored in <Var>{listQuery.data.directory}</Var>
          </T>
        </Text>
      ) : null}
    </MemoryPage>
  );
}

function MemoryNoteRow(props: {
  readonly note: MemoryNoteSummary;
  readonly scopeLabel?: string;
  readonly onPress: () => void;
}) {
  const messages = useMessages();
  const locale = useFormattingLocale();
  const { note } = props;
  const size = formatSize(note.sizeBytes, locale, messages);
  const meta = [
    ...(props.scopeLabel ? [props.scopeLabel] : []),
    ...(size !== null ? [size] : []),
  ].join(" · ");
  return (
    <ListRow
      icon="doc.text"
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
  readonly name: string;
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
    memoryEnvironment.note({ environmentId, input: { scope, name } }),
  );
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openScratch = useAtomCommand(projectEnvironment.openScratch, { reportFailure: false });
  const action = useMemoryAction();
  const [openingThread, setOpeningThread] = useState(false);

  const scopeSummary = list.data?.scopes.find((entry) => entry.scope === scope);
  const loaded = read.data;
  const note = loaded?.note;
  const live = loaded?.live !== false;
  const originThread = useOriginThreadInfo(environmentId, note?.originThreadId);

  const formatTime = (at: string) =>
    new Date(at).toLocaleString(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...hourCycleOption(is24Hour),
    });

  const targetProjectId = scopeSummary
    ? memoryConsolidationProjectId(scopeSummary, selectedProjectIds ?? null)
    : undefined;
  const canAskOnicode =
    live &&
    canOperate &&
    note !== undefined &&
    scopeSummary !== undefined &&
    (scope === "global" || targetProjectId !== undefined);
  const detachedProjectNote =
    live &&
    note !== undefined &&
    scopeSummary !== undefined &&
    scope !== "global" &&
    targetProjectId === undefined;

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
          gt`Open a project on this environment first so Onicode can update this note.`,
        );
      }
      return;
    }
    const draftsReady = await waitForComposerDraftsLoaded().then(
      () => true,
      () => false,
    );
    if (!draftsReady) {
      if (navigation.isFocused()) {
        Dialog.alert(gt`Could not open thread`, gt`Drafts could not be loaded.`);
      }
      return;
    }
    if (!navigation.isFocused()) return;
    const prompt = buildAskOnicodeMemoryPrompt({ scope: scopeSummary, note });
    const draftId = createNewTaskDraft({ environmentId, projectId });
    setComposerDraftText(draftId, prompt);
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
    if (!canAskOnicode || !note || !scopeSummary || action.busy || openingThread) return;
    setOpeningThread(true);
    void runAskOnicode().finally(() => {
      setOpeningThread(false);
    });
  };

  const title = note?.title.trim() || name || gt({ context: "settings page title" })`Memory note`;
  const scopeLabel = scopeSummary
    ? scope === "global"
      ? gt`Everywhere`
      : memoryScopeLabel(scopeSummary, messages)
    : null;

  if (!loaded || !note) {
    return (
      <MemoryPage title={title}>
        {read.error ? (
          <SettingsSection footer={read.error}>
            <View className="p-4">
              <Button label={gt`Try again`} tone="secondary" onPress={read.refresh} />
            </View>
          </SettingsSection>
        ) : (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Loading note…</T>
          </Text>
        )}
      </MemoryPage>
    );
  }

  const sizeLabel = formatSize(noteTextBytes(note), locale, messages);

  return (
    <MemoryPage title={title}>
      <Text selectable className="px-2 text-xs text-foreground-muted">
        {[
          scopeLabel,
          memoryNoteTypeLabel(note.type, messages),
          sizeLabel,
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
              <T>This note has no additional details beyond its summary.</T>
            </Text>
          )}
        </View>
      </SettingsSection>

      {originThread !== null || canAskOnicode ? (
        <SettingsSection>
          {originThread !== null ? (
            <OriginThreadRow
              environmentId={environmentId}
              threadId={originThread.threadId}
              title={originThread.title}
              archived={originThread.archived}
            />
          ) : null}
          {canAskOnicode ? (
            <ListActionRow
              icon="bubble.left.and.bubble.right"
              label={gt`Ask Onicode`}
              description={gt`Open a draft thread to update or forget this note.`}
              loading={action.busy || openingThread}
              onPress={askOnicode}
            />
          ) : null}
        </SettingsSection>
      ) : null}
      {detachedProjectNote ? (
        <Text className="px-2 text-xs text-foreground-muted">
          <T>Add this repository as a project to update it with Onicode.</T>
        </Text>
      ) : null}
    </MemoryPage>
  );
}
