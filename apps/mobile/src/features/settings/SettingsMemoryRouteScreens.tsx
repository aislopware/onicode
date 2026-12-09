import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import {
  memoryConsolidationProjectId,
  memoryNoteTypeLabel,
  memoryScopeLabel,
  memoryWriterLabel,
  offersMemory,
} from "@onicode/client-runtime/state/memory";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MemoryNote,
  MemoryNoteSummary,
  MemoryNoteType,
  MemoryReadResult,
  MemoryRevisionOp,
  MemoryScopeId,
  MemoryScopeSummary,
  ProjectId,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useProjects } from "../../state/entities";
import { memoryEnvironment } from "../../state/memory";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";
import { hourCycleOption } from "../threads/messageTimestamp";
import { useSystem24HourClock } from "../threads/useMessageTimeFormatter";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { leaveSettingsPage } from "./settings-navigation";

const NOTE_TYPES: ReadonlyArray<MemoryNoteType> = ["user", "feedback", "project", "reference"];

function MemoryPage(props: {
  readonly title: string;
  readonly menus?: Parameters<typeof SettingsScreen>[0]["menus"];
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={props.title} menus={props.menus}>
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

export function SettingsMemoryRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup =
    selectedProjectKey === null
      ? undefined
      : projectGroups.find((group) => group.key === selectedProjectKey);
  return (
    <MemoryPage title={gt`Memory`} menus={[environmentMenu]}>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Agents save notes here that later threads read, in every provider. Claude Code and Codex
          memories are imported.
        </T>
      </Text>
      {selectedTargets.length > 0 ? (
        selectedTargets.map((environment) => (
          <EnvironmentMemory
            key={environment.environmentId}
            environment={environment}
            labelled={selectedTargets.length > 1}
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
          {availableTargets.length === 0
            ? gt`Connect an environment to see its memory.`
            : gt`No environments match these filters. Change the filter above.`}
        </Text>
      )}
    </MemoryPage>
  );
}

function EnvironmentMemory(props: {
  readonly environment: SettingsTarget;
  readonly labelled: boolean;
  readonly projectIds: ReadonlySet<ProjectId> | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, label } = props.environment;
  const offered = offersMemory(props.environment.serverConfig);
  const query = useEnvironmentQuery(
    offered ? memoryEnvironment.list({ environmentId, input: {} }) : null,
  );
  const projectIds = props.projectIds;
  const scopes = (query.data?.scopes ?? []).filter(
    (scope) =>
      projectIds === null ||
      scope.scope === "global" ||
      (scope.projectIds ?? []).some((projectId) => projectIds.has(projectId)),
  );
  const heading = (scope: MemoryScopeSummary) =>
    props.labelled
      ? `${memoryScopeLabel(scope, messages)} · ${label}`
      : memoryScopeLabel(scope, messages);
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
  const empty = scopes.every((scope) => scope.notes.length === 0 && scope.deleted.length === 0);
  const inProfile = props.environment.serverConfig.profileId !== undefined;
  return (
    <>
      <Text selectable className="px-2 text-xs text-foreground-muted">
        {props.labelled
          ? gt`${{ environment: label }}: ${{ directory: query.data.directory }}`
          : query.data.directory}
      </Text>
      {empty ? (
        <EmptyState
          variant="plain"
          title={gt`No memory yet`}
          detail={gt`Agents save notes as they learn your preferences and this code. You can also write one.`}
        />
      ) : null}
      {scopes.map((scope) => (
        <MemoryScopeSections
          key={scope.scope}
          environmentId={environmentId}
          scope={scope}
          title={heading(scope)}
          selectedProjectIds={projectIds}
          listRefreshing={query.isPending}
          inProfile={inProfile}
        />
      ))}
    </>
  );
}

function MemoryScopeSections(props: {
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeSummary;
  readonly title: string;
  readonly selectedProjectIds: ReadonlySet<ProjectId> | null;
  readonly listRefreshing: boolean;
  readonly inProfile: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, scope } = props;
  const canWrite = useAtomValue(memoryEnvironment.write.permissionAtom(environmentId));
  const canConsolidate = useAtomValue(
    memoryEnvironment.setConsolidation.permissionAtom(environmentId),
  );
  const setConsolidation = useAtomCommand(memoryEnvironment.setConsolidation, {
    reportFailure: false,
  });
  const consolidation = useMemoryAction();
  const [consolidating, setConsolidating] = useState<boolean | null>(null);
  const consolidates = scope.consolidationTaskId !== undefined;
  // Held until the list has refreshed, so the switch neither flicks back meanwhile nor sticks
  // when the refresh fails or disagrees.
  if (consolidating !== null && !consolidation.busy && !props.listRefreshing) {
    setConsolidating(null);
  }
  const projectId = memoryConsolidationProjectId(scope, props.selectedProjectIds);
  const open = (name?: string) =>
    navigation.navigate("SettingsMemoryNote", {
      environmentId,
      scope: scope.scope,
      ...(name === undefined ? {} : { name }),
    });
  const scopeSyncFooter = props.inProfile
    ? String(scope.scope).startsWith("repo:local:")
      ? gt`Local to this checkout only. Bind this repository to sync notes across machines.`
      : gt`Synced across machines in your profile.`
    : undefined;
  return (
    <>
      <SettingsSection
        title={props.title}
        {...(scopeSyncFooter === undefined ? {} : { footer: scopeSyncFooter })}
      >
        {scope.notes.map((note) => (
          <MemoryNoteRow key={note.name} note={note} onPress={() => open(note.name)} />
        ))}
        <ListActionRow
          icon="plus"
          label={gt`New note`}
          disabled={!canWrite}
          onPress={() => open()}
        />
        {projectId !== undefined ? (
          <SettingsSwitchRow
            icon="moon"
            label={gt`Tidy memory nightly`}
            subtitle={gt`Each night an agent merges duplicate notes and fixes or removes ones that no longer hold.`}
            value={consolidating ?? consolidates}
            disabled={!canConsolidate || consolidation.busy}
            onValueChange={(enabled) => {
              setConsolidating(enabled);
              void consolidation
                .run(gt`Could not change nightly tidying`, () =>
                  setConsolidation({ environmentId, input: { projectId, enabled } }),
                )
                .then((result) => {
                  if (result === null) setConsolidating(null);
                });
            }}
          />
        ) : null}
      </SettingsSection>
      {scope.deleted.length > 0 ? (
        <SettingsSection
          title={gt`Deleted · ${{ scope: props.title }}`}
          footer={gt`Open a deleted note to restore it or delete it forever.`}
        >
          {scope.deleted.map((note) => (
            <MemoryNoteRow key={note.name} note={note} deleted onPress={() => open(note.name)} />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}

function memoryNoteMeta(
  note: MemoryNoteSummary,
  messages: ReturnType<typeof useMessages>,
  confirmed: string,
) {
  return [
    memoryNoteTypeLabel(note.type, messages),
    memoryWriterLabel(note.writer, messages),
    ...(note.confirmed ? [confirmed] : []),
  ].join(" · ");
}

function MemoryNoteRow(props: {
  readonly note: MemoryNoteSummary;
  readonly deleted?: boolean;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { note } = props;
  return (
    <ListRow
      icon={props.deleted ? "trash" : note.confirmed ? "checkmark.circle" : "doc.text"}
      label={note.title.trim() || note.name}
      description={note.description || undefined}
      meta={
        <Text textRole="footnote" className="text-foreground-muted">
          {memoryNoteMeta(note, messages, gt({ context: "memory note state" })`Confirmed`)}
        </Text>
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

const EMPTY_DRAFT: NoteDraft = { type: "project", title: "", description: "", body: "" };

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

export function SettingsMemoryNoteRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly scope: MemoryScopeId;
  readonly name?: string;
}>) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const locale = useFormattingLocale();
  const is24Hour = useSystem24HourClock();
  const { environmentId, scope, name } = route.params;
  const list = useEnvironmentQuery(memoryEnvironment.list({ environmentId, input: {} }));
  const read = useEnvironmentQuery(
    name === undefined ? null : memoryEnvironment.note({ environmentId, input: { scope, name } }),
  );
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
  const projects = useProjects();
  const action = useMemoryAction();
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  // A save's text, shown until the read it was made over refreshes, so old text never flashes back.
  const [written, setWritten] = useState<{
    readonly draft: NoteDraft;
    readonly over: MemoryReadResult | null;
  } | null>(null);
  const scopeSummary = list.data?.scopes.find((entry) => entry.scope === scope);
  const loaded = read.data;
  const note = loaded?.note;
  const live = name === undefined || loaded?.live === true;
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
  };
  const restoreRevision = async (noteName: string, revisionId: string) => {
    const result = await action.run(gt`Could not restore note`, () =>
      restore({ environmentId, input: { scope, name: noteName, revisionId } }),
    );
    // Unsaved edits were made to the text the restore replaced.
    if (result !== null) setDraft(null);
  };

  const title =
    name === undefined
      ? gt`New note`
      : note?.title.trim() || name || gt({ context: "settings page title" })`Memory note`;
  const scopeLabel = scopeSummary ? memoryScopeLabel(scopeSummary, messages) : null;
  // A global note joins this environment's instructions; a repository's note, one project's.
  const promoteTargets: ReadonlyArray<ProjectId | undefined> =
    scope === "global" ? [undefined] : (scopeSummary?.projectIds ?? []);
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

  return (
    <MemoryPage title={title}>
      <Text selectable className="px-2 text-sm text-foreground-muted">
        {[
          scopeLabel,
          note ? memoryWriterLabel(note.writer, messages) : null,
          note?.confirmed ? gt({ context: "memory note state" })`Confirmed` : null,
          live ? null : gt({ context: "memory note state" })`Deleted`,
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>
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
      {live ? (
        <View className="flex-row justify-end gap-2 px-1">
          {dirty && name !== undefined ? (
            <Button
              label={gt`Discard`}
              tone="secondary"
              size="compact"
              disabled={action.busy}
              onPress={() => setDraft(null)}
            />
          ) : null}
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
      ) : null}
      {name !== undefined && note ? (
        live ? (
          <SettingsSection>
            <ListActionRow
              icon="checkmark.circle"
              label={note.confirmed ? gt`Unconfirm` : gt`Confirm`}
              description={note.confirmed ? undefined : gt`Mark that you checked this note.`}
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
            {list.data?.promoteAvailable
              ? promoteTargets.map((projectId) => (
                  <ListActionRow
                    key={projectId ?? "environment"}
                    icon="text.alignleft"
                    label={gt`Move to instructions`}
                    description={
                      projectId === undefined
                        ? gt`Every thread on this environment follows it, and the note leaves memory.`
                        : gt`Every thread in ${{ project: projectTitle(projectId) }} follows it, and the note leaves memory.`
                    }
                    disabled={!canPromote || action.busy}
                    onPress={() =>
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
                                  name,
                                  ...(projectId === undefined ? {} : { projectId }),
                                },
                              }),
                            )
                            .then((result) => {
                              if (result !== null) leave();
                            }),
                      })
                    }
                  />
                ))
              : null}
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Delete`}
              description={gt`You can restore it later.`}
              disabled={!canRemove || action.busy}
              onPress={() =>
                void action
                  .run(gt`Could not delete note`, () =>
                    remove({ environmentId, input: { scope, name } }),
                  )
                  .then((result) => {
                    // A deleted note is read-only, so its unsaved edits have nowhere to go.
                    if (result !== null) setDraft(null);
                  })
              }
            />
          </SettingsSection>
        ) : (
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
        )
      ) : null}
      {name !== undefined && loaded && loaded.revisions.length > 0 ? (
        <SettingsSection
          title={gt`History`}
          footer={gt`Restoring a version keeps the current one in history.`}
        >
          {loaded.revisions.map((revision) => (
            <ListActionRow
              key={revision.id}
              icon="arrow.uturn.backward"
              label={revision.title.trim() || name}
              description={`${revisionOpLabel(revision.op, gt)} · ${formatTime(revision.at)}`}
              disabled={!canRestore || action.busy}
              onPress={() =>
                Dialog.confirm({
                  title: gt`Restore this version?`,
                  confirmText: gt`Restore`,
                  onConfirm: () => void restoreRevision(name, revision.id),
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}
    </MemoryPage>
  );
}
