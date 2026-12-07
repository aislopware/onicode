import { useAtomValue } from "@effect/atom-react";
import { formatBytes, formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeProjectRef } from "@onicode/client-runtime/environment";
import { offersInstructions } from "@onicode/client-runtime/state/instructions";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  INSTRUCTIONS_WARN_BYTES,
  InstructionsError,
  instructionsByteLength,
  type AgentInstructionsScope,
  type EnvironmentId,
  type ProjectId,
} from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useProject } from "../../state/entities";
import { instructionsEnvironment } from "../../state/instructions";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import {
  editInstructionsDraft,
  shownInstructionsEntry,
  type InstructionsDraft,
  type InstructionsWritten,
} from "./instructions.logic";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** Set when a thread opens the page: that environment, and the thread's project first. */
const isInstructionsError = Schema.is(InstructionsError);

export type SettingsInstructionsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId;
};

interface InstructionsEditorTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly scope: AgentInstructionsScope;
}

const editorKey = (environmentId: EnvironmentId, scope: AgentInstructionsScope) =>
  scope.type === "project" ? `${environmentId}:project:${scope.projectId}` : `${environmentId}`;

export function SettingsInstructionsRouteScreen({
  route,
}: StaticScreenProps<SettingsInstructionsRouteParams | undefined>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const filter = useSettingsEnvironmentFilter();
  const pinned = route.params;
  const pinnedProjectId = pinned?.projectId;
  const pinnedProject = useProject(
    pinned === undefined || pinnedProjectId === undefined
      ? null
      : scopeProjectRef(pinned.environmentId, pinnedProjectId),
  );
  const [drafts, setDrafts] = useState<Readonly<Record<string, InstructionsDraft>>>({});

  const targets = pinned
    ? filter.availableTargets.filter((target) => target.environmentId === pinned.environmentId)
    : filter.selectedTargets;
  const capable = targets.filter((target) => offersInstructions(target.serverConfig));
  const projectSelected = !pinned && filter.selectedProjectKey !== null;
  const selectedProject = projectSelected
    ? filter.projectGroups.find((group) => group.key === filter.selectedProjectKey)
    : undefined;
  const environmentEditors = capable.map((target): InstructionsEditorTarget => {
    const scope = { type: "environment" } as const;
    return {
      key: editorKey(target.environmentId, scope),
      environmentId: target.environmentId,
      title: gt`Every project on ${{ environment: target.label }}`,
      scope,
    };
  });
  const projectEditors = (
    pinnedProjectId !== undefined
      ? capable.map((target) => ({
          target,
          projectId: pinnedProjectId,
          projectTitle: pinnedProject?.title ?? gt`This project`,
        }))
      : (selectedProject?.members ?? []).flatMap((member) => {
          const target = capable.find(
            (entry) => entry.environmentId === member.project.environmentId,
          );
          return target === undefined
            ? []
            : [{ target, projectId: member.project.id, projectTitle: member.project.title }];
        })
  ).map(({ target, projectId, projectTitle }): InstructionsEditorTarget => {
    const scope = { type: "project", projectId } as const;
    return {
      key: editorKey(target.environmentId, scope),
      environmentId: target.environmentId,
      title: gt`${{ project: projectTitle }} on ${{ environment: target.label }}`,
      scope,
    };
  });
  const editors = pinned
    ? [...projectEditors, ...environmentEditors]
    : projectSelected
      ? projectEditors
      : environmentEditors;

  // Drafts of editors a filter change hid still count: leaving would lose them unseen.
  const hasChanges = Object.keys(drafts).length > 0;
  usePreventRemove(hasChanges, ({ data }) =>
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => navigation.dispatch(data.action),
      },
    ]),
  );

  const unavailable =
    targets.length === 0
      ? pinned
        ? gt`Connect to this environment to edit its instructions.`
        : gt`Use the filter above to select a connected environment.`
      : capable.length === 0
        ? gt`Update Onicode on this environment to keep instructions.`
        : editors.length === 0
          ? gt`Select a project with a checkout on a connected environment.`
          : null;

  return (
    <SettingsScreen
      title={gt`Instructions`}
      menus={pinned ? undefined : [environmentMenu]}
      // Native Back pops before removal guards; a bar action lets the guard run first.
      guardBack={hasChanges}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            Agents get these instructions when a conversation starts. A project's instructions add
            to the ones for every project.
          </T>
        </Text>
        {unavailable !== null ? (
          <Text className="px-2 text-base text-foreground-muted">{unavailable}</Text>
        ) : (
          editors.map((editor) => (
            <InstructionsEditor
              key={editor.key}
              target={editor}
              draft={drafts[editor.key]}
              onDraft={(draft) =>
                setDrafts((current) => {
                  const rest = Object.fromEntries(
                    Object.entries(current).filter(([key]) => key !== editor.key),
                  );
                  return draft === undefined ? rest : { ...rest, [editor.key]: draft };
                })
              }
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function InstructionsEditor(props: {
  readonly target: InstructionsEditorTarget;
  readonly draft: InstructionsDraft | undefined;
  readonly onDraft: (draft: InstructionsDraft | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { environmentId, scope } = props.target;
  const permitted = useAtomValue(instructionsEnvironment.write.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    permitted
      ? instructionsEnvironment.read({
          environmentId,
          input: scope.type === "project" ? { projectId: scope.projectId } : {},
        })
      : null,
  );
  const write = useAtomCommand(instructionsEnvironment.write);
  const [written, setWritten] = useState<InstructionsWritten | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const read = scope.type === "project" ? query.data?.project : query.data?.environment;
  const saved = shownInstructionsEntry(read, written);

  if (permitted && saved === undefined && query.error !== null) {
    return (
      <SettingsSection title={props.target.title}>
        <View className="gap-3 px-4 py-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {query.error}
          </Text>
          <Button label={gt`Try again`} tone="secondary" size="compact" onPress={query.refresh} />
        </View>
      </SettingsSection>
    );
  }

  if (!permitted || saved === undefined) {
    return (
      <SettingsSection title={props.target.title}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {!permitted
            ? gt`This connection cannot change instructions on this environment.`
            : gt`Loading…`}
        </Text>
      </SettingsSection>
    );
  }

  const draft = props.draft;
  const text = draft?.text ?? saved.text;
  const bytes = draft === undefined ? saved.bytes : instructionsByteLength(text);
  const warnBytes = query.data?.warnBytes ?? INSTRUCTIONS_WARN_BYTES;
  const oversized = bytes > warnBytes;
  const removes = draft !== undefined && text.trim() === "" && saved.text !== "";
  // A save from elsewhere refreshes the read; the edits stay and the choice is offered here.
  const changedElsewhere = conflict || (draft !== undefined && saved.updatedAt !== draft.base);

  const save = async (overwrite: boolean) => {
    if (draft === undefined || saving) return;
    setSaving(true);
    setConflict(false);
    const result = await write({
      environmentId,
      input: {
        scope,
        text: draft.text,
        ...(overwrite ? {} : { expectedUpdatedAt: draft.base }),
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setWritten({ entry: result.value.entry, over: read });
      props.onDraft(undefined);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    if (isInstructionsError(failure) && failure.reason === "conflict") {
      setConflict(true);
      return;
    }
    Dialog.alert(
      gt`Could not save instructions`,
      failure instanceof Error ? failure.message : gt`An error occurred.`,
    );
  };
  const reload = () => {
    setConflict(false);
    setWritten(null);
    props.onDraft(undefined);
    query.refresh();
  };

  return (
    <SettingsSection title={props.target.title}>
      <View className="gap-3 px-4 py-3">
        <AppTextInput
          accessibilityLabel={props.target.title}
          value={text}
          onChangeText={(next) => props.onDraft(editInstructionsDraft(saved, draft, next))}
          editable={!saving}
          multiline
          scrollEnabled
          textAlignVertical="top"
          autoCapitalize="sentences"
          placeholder={gt`No instructions yet`}
          className="max-h-96 min-h-40 rounded-xl px-3 py-2 text-base text-foreground"
        />
        <View className="flex-row items-center gap-2">
          <Text
            className={cn(
              "min-w-0 flex-1 text-xs tabular-nums",
              oversized ? "text-warning-foreground" : "text-foreground-muted",
            )}
          >
            {formatBytes(bytes, locale, m)}
          </Text>
          {draft !== undefined ? (
            <Button
              label={gt({ context: "verb, discards unsaved edits" })`Revert`}
              tone="text"
              size="compact"
              disabled={saving}
              onPress={() => {
                setConflict(false);
                props.onDraft(undefined);
              }}
            />
          ) : null}
          <Button
            label={gt`Save`}
            tone="primary"
            size="compact"
            disabled={draft === undefined || saving}
            loading={saving}
            onPress={() => void save(false)}
          />
        </View>
        {oversized ? (
          <Text className="text-xs leading-normal text-warning-foreground">
            {gt`Instructions over ${{ limit: formatCapacity(warnBytes, locale, m) }} crowd the agent's context. They still save.`}
          </Text>
        ) : null}
        {removes ? (
          <Text className="text-xs leading-normal text-foreground-muted">
            <T>Saving an empty text removes these instructions.</T>
          </Text>
        ) : null}
        {changedElsewhere ? (
          <View className="gap-2">
            <Text className="text-xs leading-normal text-warning-foreground">
              <T>
                These instructions changed somewhere else since you started editing. Reload to see
                them and discard your edits, or keep yours to save over them.
              </T>
            </Text>
            <View className="flex-row gap-2">
              <Button
                label={gt({ context: "verb, loads the latest saved instructions" })`Reload`}
                tone="secondary"
                size="compact"
                disabled={saving}
                onPress={reload}
              />
              <Button
                label={gt`Keep mine`}
                tone="secondary"
                size="compact"
                disabled={saving}
                loading={saving}
                onPress={() => void save(true)}
              />
            </View>
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
