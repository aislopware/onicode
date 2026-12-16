import { useAtomValue } from "@effect/atom-react";
import { formatBytes, formatCapacity } from "@onicode/client-runtime/byteSize";
import { scopeProjectRef } from "@onicode/client-runtime/environment";
import {
  parseInstructionSections,
  splitInstructionsBySelection,
} from "@onicode/client-runtime/instructions/share-sections";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@onicode/client-runtime/state/runtime";
import {
  INSTRUCTIONS_WARN_BYTES,
  InstructionsError,
  instructionsByteLength,
  type AgentInstructionsEntry,
  type AgentInstructionsScope,
  type EnvironmentId,
  type IsoDateTime,
  type ProfileId,
  type ProfileSyncMachineInstructionEntry,
  type ProjectId,
  type SyncedInstructionsEntry,
  type SyncedInstructionsScope,
} from "@onicode/contracts";
import * as Schema from "effect/Schema";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { RelativeTime } from "../../components/RelativeTime";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListSection } from "../../components/ui/ListSection";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Sheet } from "../../components/ui/Sheet";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { cn } from "../../lib/cn";
import { useProject } from "../../state/entities";
import { instructionsEnvironment } from "../../state/instructions";
import { profileSyncEnvironment } from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import {
  editInstructionsDraft,
  shownInstructionsEntry,
  type InstructionsDraft,
  type InstructionsEntryLike,
  type InstructionsWritten,
} from "./instructions.logic";
import {
  ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES,
  combinedInstructionsByteBudget,
} from "./profileSync.logic";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";

/** Set when a thread opens the page: that environment, and the thread's project first. */
const isInstructionsError = Schema.is(InstructionsError);

export type SettingsInstructionsRouteParams = {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId;
};

interface InstructionsEditorGroupTarget {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly serverProfileId: ProfileId | null;
  readonly projectId?: ProjectId;
  readonly projectTitle?: string;
}

const EMPTY_SHARED_INSTRUCTIONS_ENTRY: SyncedInstructionsEntry = {
  scope: { type: "shared" },
  text: "",
  updatedAt: null,
  bytes: 0,
};

const draftKey = (
  environmentId: EnvironmentId,
  tier: "shared" | "environment" | "repo" | "project",
  projectId?: ProjectId,
) =>
  projectId === undefined ? `${environmentId}:${tier}` : `${environmentId}:${tier}:${projectId}`;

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
  const projectSelected = !pinned && filter.selectedProjectKey !== null;
  const selectedProject = projectSelected
    ? filter.projectGroups.find((group) => group.key === filter.selectedProjectKey)
    : undefined;

  const environmentGroups: ReadonlyArray<InstructionsEditorGroupTarget> = targets.map((target) => ({
    key: `env:${target.environmentId}`,
    environmentId: target.environmentId,
    environmentLabel: target.label,
    serverProfileId: target.serverConfig.profileId ?? null,
  }));

  const projectGroups: ReadonlyArray<InstructionsEditorGroupTarget> = (
    pinnedProjectId !== undefined
      ? targets.map((target) => ({
          target,
          projectId: pinnedProjectId,
          projectTitle: pinnedProject?.title ?? gt`This project`,
        }))
      : (selectedProject?.members ?? []).flatMap((member) => {
          const target = targets.find(
            (entry) => entry.environmentId === member.project.environmentId,
          );
          return target === undefined
            ? []
            : [{ target, projectId: member.project.id, projectTitle: member.project.title }];
        })
  ).map(({ target, projectId, projectTitle }) => ({
    key: `project:${target.environmentId}:${projectId}`,
    environmentId: target.environmentId,
    environmentLabel: target.label,
    serverProfileId: target.serverConfig.profileId ?? null,
    projectId,
    projectTitle,
  }));

  const groups =
    pinned !== undefined
      ? pinnedProjectId !== undefined
        ? projectGroups
        : environmentGroups
      : projectSelected
        ? projectGroups
        : environmentGroups;

  const updateDraft = (key: string, draft: InstructionsDraft | undefined) =>
    setDrafts((current) => {
      const rest = Object.fromEntries(
        Object.entries(current).filter(([entryKey]) => entryKey !== key),
      );
      return draft === undefined ? rest : { ...rest, [key]: draft };
    });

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
      : groups.length === 0
        ? gt`Select a project with a checkout on a connected environment.`
        : null;

  return (
    <SettingsScreen
      title={gt`Instructions`}
      {...(pinned ? {} : { menus: [environmentMenu] })}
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
            Agents get these instructions when a conversation starts. Shared profile and repository
            instructions combine with this machine's local instructions.
          </T>
        </Text>
        {unavailable !== null ? (
          <Text className="px-2 text-base text-foreground-muted">{unavailable}</Text>
        ) : (
          groups.map((group) => (
            <InstructionsTierGroup
              key={group.key}
              group={group}
              drafts={drafts}
              onDraft={updateDraft}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function InstructionsTierGroup(props: {
  readonly group: InstructionsEditorGroupTarget;
  readonly drafts: Readonly<Record<string, InstructionsDraft>>;
  readonly onDraft: (key: string, draft: InstructionsDraft | undefined) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const { environmentId, environmentLabel, serverProfileId, projectId, projectTitle } = props.group;
  const [localWritten, setLocalWritten] =
    useState<InstructionsWritten<AgentInstructionsEntry> | null>(null);
  const [sharedWritten, setSharedWritten] =
    useState<InstructionsWritten<SyncedInstructionsEntry> | null>(null);
  const [shareSnapshot, setShareSnapshot] = useState<{
    readonly sessionId: number;
    readonly localText: string;
    readonly localUpdatedAt: IsoDateTime | null;
    readonly sharedText: string;
    readonly sharedUpdatedAt: IsoDateTime | null;
  } | null>(null);
  const canWriteLocal = useAtomValue(instructionsEnvironment.write.permissionAtom(environmentId));
  const canWriteShared = useAtomValue(
    instructionsEnvironment.writeShared.permissionAtom(environmentId),
  );
  const writeSharedCmd = useAtomCommand(instructionsEnvironment.writeShared);
  const writeLocalCmd = useAtomCommand(instructionsEnvironment.write);
  const listMachineInstructionsCmd = useAtomCommand(
    profileSyncEnvironment.listMachineInstructions,
    { reportFailure: false },
  );
  const [machineContextOpen, setMachineContextOpen] = useState(false);
  const [machineEntriesState, setMachineEntriesState] = useState<{
    readonly environmentId: EnvironmentId;
    readonly entries: ReadonlyArray<ProfileSyncMachineInstructionEntry> | null;
    readonly error: string | null;
  } | null>(null);
  const [loadingMachineEntries, setLoadingMachineEntries] = useState(false);
  const [promotingMemberId, setPromotingMemberId] = useState<string | null>(null);
  const machineEntries =
    machineEntriesState !== null && machineEntriesState.environmentId === environmentId
      ? machineEntriesState.entries
      : null;
  const machineEntriesError =
    machineEntriesState !== null && machineEntriesState.environmentId === environmentId
      ? machineEntriesState.error
      : null;
  const query = useEnvironmentQuery(
    canWriteLocal || canWriteShared
      ? instructionsEnvironment.read({
          environmentId,
          input: projectId === undefined ? {} : { projectId },
        })
      : null,
  );
  const profileSyncStatusQuery = useEnvironmentQuery(
    profileSyncEnvironment.status({ environmentId, input: {} }),
  );
  const isJoinedToProfile =
    profileSyncStatusQuery.data !== null
      ? profileSyncStatusQuery.data.profileId !== null
      : serverProfileId !== null;
  const emptyRepoEntry = useMemo<SyncedInstructionsEntry | undefined>(
    () =>
      projectId === undefined
        ? undefined
        : { scope: { type: "repo", projectId }, text: "", updatedAt: null, bytes: 0 },
    [projectId],
  );

  const fallbackTitle =
    projectId !== undefined
      ? gt`${{ project: projectTitle ?? gt`This project` }} on ${{ environment: environmentLabel }}`
      : gt`Every project on ${{ environment: environmentLabel }}`;

  if ((canWriteLocal || canWriteShared) && query.data === null && query.error !== null) {
    return (
      <SettingsSection title={fallbackTitle}>
        <View className="gap-3 px-4 py-3">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            {query.error}
          </Text>
          <Button label={gt`Try again`} tone="secondary" size="compact" onPress={query.refresh} />
        </View>
      </SettingsSection>
    );
  }

  if (!canWriteLocal && !canWriteShared) {
    return (
      <SettingsSection title={fallbackTitle}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          <T>This connection cannot change instructions on this environment.</T>
        </Text>
      </SettingsSection>
    );
  }

  if (query.data === null) {
    return (
      <SettingsSection title={fallbackTitle}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading…`}</Text>
      </SettingsSection>
    );
  }

  const data = query.data;
  const warnBytes = data.warnBytes ?? INSTRUCTIONS_WARN_BYTES;
  const isProjectView = projectId !== undefined;
  const sharedEntry: SyncedInstructionsEntry | undefined =
    data.shared ?? (isJoinedToProfile ? EMPTY_SHARED_INSTRUCTIONS_ENTRY : undefined);
  const repoEntry: SyncedInstructionsEntry | undefined =
    data.repo ??
    (isProjectView && isJoinedToProfile && data.repoScopeKey !== undefined
      ? emptyRepoEntry
      : undefined);

  const sharedKey = draftKey(environmentId, "shared");
  const envKey = draftKey(environmentId, "environment");
  const repoKey = draftKey(environmentId, "repo", projectId);
  const projectKey = draftKey(environmentId, "project", projectId);

  const combinedTexts: string[] = [
    props.drafts[sharedKey]?.text ?? sharedEntry?.text ?? "",
    props.drafts[envKey]?.text ?? data.environment.text,
    ...(isProjectView
      ? [
          props.drafts[repoKey]?.text ?? repoEntry?.text ?? "",
          props.drafts[projectKey]?.text ?? data.project?.text ?? "",
        ]
      : []),
  ];
  const combined = combinedInstructionsByteBudget(combinedTexts, warnBytes);

  const shownLocalEntry =
    shownInstructionsEntry(data.environment, localWritten) ?? data.environment;
  const shownSharedEntry =
    sharedEntry !== undefined
      ? (shownInstructionsEntry(sharedEntry, sharedWritten) ?? sharedEntry)
      : undefined;

  const canShareSections =
    !isProjectView &&
    shownSharedEntry !== undefined &&
    canWriteShared &&
    canWriteLocal &&
    props.drafts[sharedKey] === undefined &&
    props.drafts[envKey] === undefined &&
    shownLocalEntry.text.trim().length > 0;

  const handleOpenShareSections = () => {
    if (shownSharedEntry === undefined) return;
    setShareSnapshot((prev) => ({
      sessionId: (prev?.sessionId ?? 0) + 1,
      localText: shownLocalEntry.text,
      localUpdatedAt: shownLocalEntry.updatedAt,
      sharedText: shownSharedEntry.text,
      sharedUpdatedAt: shownSharedEntry.updatedAt,
    }));
  };

  const handleApplyShareSplit = async ({
    nextSharedText,
    nextLocalText,
  }: {
    readonly nextSharedText: string;
    readonly nextLocalText: string;
  }) => {
    const snapshot = shareSnapshot;
    if (snapshot === null) return false;
    const sharedResult = await writeSharedCmd({
      environmentId,
      input: {
        scope: { type: "shared" },
        text: nextSharedText,
        expectedUpdatedAt: snapshot.sharedUpdatedAt,
      },
    });
    if (sharedResult._tag !== "Success") {
      if (!isAtomCommandInterrupted(sharedResult)) {
        Dialog.alert(
          gt`Could not save shared instructions`,
          gt`Try reloading instructions and sharing again.`,
        );
      }
      return false;
    }
    const localResult = await writeLocalCmd({
      environmentId,
      input: {
        scope: { type: "environment" },
        text: nextLocalText,
        expectedUpdatedAt: snapshot.localUpdatedAt,
      },
    });
    if (localResult._tag !== "Success") {
      if (!isAtomCommandInterrupted(localResult)) {
        Dialog.alert(
          gt`Shared instructions saved`,
          gt`Moved sections to All my machines, but could not trim This machine. Reload and remove duplicates manually.`,
        );
      }
      props.onDraft(sharedKey, undefined);
      setSharedWritten({ entry: sharedResult.value.entry, over: sharedEntry });
      setShareSnapshot(null);
      query.refresh();
      return false;
    }
    props.onDraft(sharedKey, undefined);
    props.onDraft(envKey, undefined);
    setSharedWritten({ entry: sharedResult.value.entry, over: sharedEntry });
    setLocalWritten({ entry: localResult.value.entry, over: data.environment });
    query.refresh();
    return true;
  };

  const loadMachineEntries = () => {
    if (loadingMachineEntries) return;
    const requestedEnvId = environmentId;
    setLoadingMachineEntries(true);
    void listMachineInstructionsCmd({ environmentId: requestedEnvId, input: {} }).then((res) => {
      setLoadingMachineEntries(false);
      if (res._tag === "Success") {
        setMachineEntriesState({
          environmentId: requestedEnvId,
          entries: res.value.entries,
          error: null,
        });
      } else {
        setMachineEntriesState({
          environmentId: requestedEnvId,
          entries: null,
          error: gt`Could not load other machines' local instructions.`,
        });
      }
    });
  };

  const handleToggleMachineContext = () => {
    const nextOpen = !machineContextOpen;
    setMachineContextOpen(nextOpen);
    if (nextOpen && machineEntries === null && !loadingMachineEntries) {
      loadMachineEntries();
    }
  };

  const splitInstructionBlocks = (text: string): ReadonlyArray<string> => {
    const blocks: Array<string> = [];
    let current: Array<string> = [];
    let openFence: { readonly char: "`" | "~"; readonly length: number } | null = null;
    const flush = () => {
      const joined = current
        .map((line) => line.trimEnd())
        .join("\n")
        .trim();
      if (joined.length > 0) blocks.push(joined);
      current = [];
    };
    for (const line of text.split(/\r?\n/)) {
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (openFence !== null) {
        current.push(line);
        if (
          fenceMatch !== null &&
          fenceMatch[1]![0] === openFence.char &&
          fenceMatch[1]!.length >= openFence.length &&
          line.trim().slice(fenceMatch[1]!.length).trim().length === 0
        ) {
          openFence = null;
        }
        continue;
      }
      if (fenceMatch !== null) {
        openFence = { char: fenceMatch[1]![0] as "`" | "~", length: fenceMatch[1]!.length };
        current.push(line);
        continue;
      }
      if (line.trim().length === 0) {
        flush();
        continue;
      }
      current.push(line);
    }
    flush();
    return blocks;
  };

  const diffPeerBlocks = (peerText: string, baseSharedText: string) => {
    const existing = new Set(splitInstructionBlocks(baseSharedText));
    const addedBlocks: Array<string> = [];
    for (const block of splitInstructionBlocks(peerText)) {
      if (existing.has(block)) continue;
      existing.add(block);
      addedBlocks.push(block);
    }
    const base = baseSharedText.trimEnd();
    const addition = addedBlocks.join("\n\n");
    const mergedText =
      addition.length === 0
        ? baseSharedText
        : base.length === 0
          ? `${addition}\n`
          : `${base}\n\n${addition}\n`;
    return { addedBlocks, mergedText };
  };

  const currentSharedDraft = props.drafts[sharedKey];
  const currentSharedText = currentSharedDraft?.text ?? shownSharedEntry?.text ?? "";

  const handlePromotePeerLines = async (entry: ProfileSyncMachineInstructionEntry) => {
    if (shownSharedEntry === undefined || promotingMemberId !== null) return;
    const { addedBlocks, mergedText } = diffPeerBlocks(entry.text, currentSharedText);
    if (addedBlocks.length === 0) return;
    // If the user has unsaved edits in the shared draft, merge into the draft instead of discarding it.
    if (currentSharedDraft !== undefined && currentSharedDraft.text !== shownSharedEntry.text) {
      props.onDraft(sharedKey, { ...currentSharedDraft, text: mergedText });
      return;
    }
    setPromotingMemberId(entry.memberId);
    const res = await writeSharedCmd({
      environmentId,
      input: {
        scope: { type: "shared" },
        text: mergedText,
        expectedUpdatedAt: shownSharedEntry.updatedAt,
      },
    });
    setPromotingMemberId(null);
    if (res._tag === "Success") {
      setSharedWritten({ entry: res.value.entry, over: shownSharedEntry });
      query.refresh();
    } else if (!isAtomCommandInterrupted(res)) {
      Dialog.alert(gt`Could not save shared instructions`, gt`Try again after reloading.`);
    }
  };

  return (
    <View className="gap-5">
      {isProjectView ? (
        <>
          {repoEntry !== undefined ? (
            <SyncedInstructionsCard
              environmentId={environmentId}
              title={gt`This repo, all machines`}
              subtitle={
                data.repoScopeKey !== undefined
                  ? gt`Synced across bound checkouts of ${{ repo: data.repoScopeKey }}`
                  : gt`Synced across every bound checkout of this repository`
              }
              scope={{ type: "repo", projectId }}
              read={repoEntry}
              warnBytes={warnBytes}
              permitted={canWriteShared}
              draft={props.drafts[repoKey]}
              onDraft={(next) => props.onDraft(repoKey, next)}
              onRefresh={query.refresh}
            />
          ) : null}
          {data.project !== undefined ? (
            <LocalInstructionsCard
              environmentId={environmentId}
              title={
                repoEntry !== undefined
                  ? gt`This checkout (${{ environment: environmentLabel }})`
                  : gt`${{ project: projectTitle ?? gt`This project` }} on ${{ environment: environmentLabel }}`
              }
              scope={{ type: "project", projectId }}
              read={data.project}
              warnBytes={warnBytes}
              permitted={canWriteLocal}
              draft={props.drafts[projectKey]}
              onDraft={(next) => props.onDraft(projectKey, next)}
              onRefresh={query.refresh}
            />
          ) : null}
        </>
      ) : (
        <>
          {sharedEntry !== undefined ? (
            <SyncedInstructionsCard
              environmentId={environmentId}
              title={gt`All my machines`}
              subtitle={gt`Synced across your profile`}
              scope={{ type: "shared" }}
              read={sharedEntry}
              warnBytes={warnBytes}
              permitted={canWriteShared}
              draft={props.drafts[sharedKey]}
              onDraft={(next) => props.onDraft(sharedKey, next)}
              onSaved={(entry) => setSharedWritten({ entry, over: sharedEntry })}
              onRefresh={query.refresh}
            />
          ) : null}
          <LocalInstructionsCard
            environmentId={environmentId}
            title={
              sharedEntry !== undefined
                ? gt`This machine (${{ environment: environmentLabel }})`
                : gt`Every project on ${{ environment: environmentLabel }}`
            }
            scope={{ type: "environment" }}
            read={data.environment}
            warnBytes={warnBytes}
            permitted={canWriteLocal}
            draft={props.drafts[envKey]}
            onDraft={(next) => props.onDraft(envKey, next)}
            onSaved={(entry) => setLocalWritten({ entry, over: data.environment })}
            onRefresh={query.refresh}
            {...(canShareSections ? { onShareSections: handleOpenShareSections } : {})}
          />
          {shareSnapshot !== null ? (
            <ShareSectionsSheet
              key={shareSnapshot.sessionId}
              localText={shareSnapshot.localText}
              sharedText={shareSnapshot.sharedText}
              onClose={() => setShareSnapshot(null)}
              onApply={handleApplyShareSplit}
            />
          ) : null}
          {isJoinedToProfile ? (
            <SettingsSection title={gt`Other machines' local instructions`}>
              <Pressable
                accessibilityRole="button"
                onPress={handleToggleMachineContext}
                className="flex-row items-center justify-between px-4 py-3 active:opacity-70"
              >
                <Text className="font-oni-medium text-sm text-foreground">
                  {machineContextOpen ? gt`Hide machine context` : gt`Show machine context`}
                </Text>
                <Text className="text-xs text-foreground-muted">
                  <T>Read-only</T>
                </Text>
              </Pressable>
              {machineContextOpen ? (
                loadingMachineEntries ? (
                  <Text className="border-t border-border-subtle px-4 py-3 text-sm text-foreground-muted">
                    <T>Loading machine instructions…</T>
                  </Text>
                ) : machineEntriesError !== null ? (
                  <View className="gap-2 border-t border-border-subtle px-4 py-3">
                    <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                      {machineEntriesError}
                    </Text>
                    <Button
                      label={gt`Try again`}
                      tone="secondary"
                      size="compact"
                      onPress={loadMachineEntries}
                    />
                  </View>
                ) : machineEntries === null ? (
                  <View className="gap-2 border-t border-border-subtle px-4 py-3">
                    <Button
                      label={gt`Load`}
                      tone="secondary"
                      size="compact"
                      onPress={loadMachineEntries}
                    />
                  </View>
                ) : machineEntries.filter((e) => !e.isSelf).length === 0 ? (
                  <Text className="border-t border-border-subtle px-4 py-3 text-sm text-foreground-muted">
                    <T>No other machines have published local instructions yet.</T>
                  </Text>
                ) : (
                  machineEntries
                    .filter((e) => !e.isSelf)
                    .map((entry) => {
                      const peerDiff =
                        shownSharedEntry !== undefined
                          ? diffPeerBlocks(entry.text, currentSharedText)
                          : { addedBlocks: [], mergedText: currentSharedText };
                      return (
                        <View
                          key={entry.memberId}
                          className="gap-2 border-t border-border-subtle px-4 py-3"
                        >
                          <View className="flex-row items-center justify-between gap-2">
                            <Text className="font-oni-medium text-sm text-foreground">
                              {entry.label}
                            </Text>
                            <Text className="text-xs text-foreground-muted">
                              <RelativeTime timestamp={entry.updatedAt} />
                            </Text>
                          </View>
                          {entry.text.trim().length > 0 ? (
                            <Text className="text-xs text-foreground-muted">{entry.text}</Text>
                          ) : (
                            <Text className="text-xs text-foreground-muted">
                              <T>No local instructions on this machine.</T>
                            </Text>
                          )}
                          {canWriteShared &&
                          shownSharedEntry !== undefined &&
                          peerDiff.addedBlocks.length > 0 ? (
                            <View className="pt-1">
                              <Button
                                label={gt`Promote to All my machines`}
                                tone="secondary"
                                size="compact"
                                disabled={promotingMemberId !== null}
                                loading={promotingMemberId === entry.memberId}
                                onPress={() => void handlePromotePeerLines(entry)}
                              />
                            </View>
                          ) : null}
                        </View>
                      );
                    })
                )
              ) : null}
            </SettingsSection>
          ) : null}
        </>
      )}

      {combined.overAntigravityLimit ? (
        <View className="gap-1 rounded-2xl bg-warning/60 px-4 py-3">
          <Text className="font-oni-medium text-xs text-warning-foreground">
            {gt`Combined instructions: ${{ size: formatBytes(combined.totalBytes, locale, m) }}`}
          </Text>
          <Text className="text-xs leading-normal text-warning-foreground">
            {combined.overWarnLimit
              ? gt`Combined instructions exceed ${{ limit: formatCapacity(warnBytes, locale, m) }} and ${{ agyLimit: formatCapacity(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES, locale, m) }} (Antigravity truncates above 24 KB). They still save, but trimming is recommended.`
              : gt`Combined instructions exceed ${{ agyLimit: formatCapacity(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES, locale, m) }}. Antigravity drops instruction text beyond 24 KB.`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function LocalInstructionsCard(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly scope: AgentInstructionsScope;
  readonly read: AgentInstructionsEntry;
  readonly warnBytes: number;
  readonly permitted: boolean;
  readonly draft: InstructionsDraft | undefined;
  readonly onDraft: (draft: InstructionsDraft | undefined) => void;
  readonly onSaved?: (entry: AgentInstructionsEntry) => void;
  readonly onRefresh: () => void;
  readonly onShareSections?: () => void;
}) {
  const write = useAtomCommand(instructionsEnvironment.write);
  return (
    <InstructionsEditorCard
      title={props.title}
      read={props.read}
      warnBytes={props.warnBytes}
      permitted={props.permitted}
      draft={props.draft}
      onDraft={props.onDraft}
      {...(props.onSaved === undefined ? {} : { onSaved: props.onSaved })}
      onRefresh={props.onRefresh}
      {...(props.onShareSections === undefined ? {} : { onShareSections: props.onShareSections })}
      onSave={async (text, expectedUpdatedAt) =>
        write({
          environmentId: props.environmentId,
          input: {
            scope: props.scope,
            text,
            ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
          },
        })
      }
    />
  );
}

function SyncedInstructionsCard(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly subtitle: string;
  readonly scope: SyncedInstructionsScope;
  readonly read: SyncedInstructionsEntry;
  readonly warnBytes: number;
  readonly permitted: boolean;
  readonly draft: InstructionsDraft | undefined;
  readonly onDraft: (draft: InstructionsDraft | undefined) => void;
  readonly onSaved?: (entry: SyncedInstructionsEntry) => void;
  readonly onRefresh: () => void;
}) {
  const writeShared = useAtomCommand(instructionsEnvironment.writeShared);
  return (
    <InstructionsEditorCard
      title={props.title}
      subtitle={props.subtitle}
      read={props.read}
      warnBytes={props.warnBytes}
      permitted={props.permitted}
      draft={props.draft}
      onDraft={props.onDraft}
      {...(props.onSaved === undefined ? {} : { onSaved: props.onSaved })}
      onRefresh={props.onRefresh}
      onSave={async (text, expectedUpdatedAt) =>
        writeShared({
          environmentId: props.environmentId,
          input: {
            scope: props.scope,
            text,
            ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
          },
        })
      }
    />
  );
}

function InstructionsEditorCard<T extends InstructionsEntryLike>(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly read: T;
  readonly warnBytes: number;
  readonly permitted: boolean;
  readonly draft: InstructionsDraft | undefined;
  readonly onDraft: (draft: InstructionsDraft | undefined) => void;
  readonly onSaved?: (entry: T) => void;
  readonly onRefresh: () => void;
  readonly onShareSections?: () => void;
  readonly onSave: (
    text: string,
    expectedUpdatedAt: string | null | undefined,
  ) => Promise<AtomCommandResult<{ readonly entry: T }, unknown>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [written, setWritten] = useState<InstructionsWritten<T> | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const saved = shownInstructionsEntry(props.read, written) ?? props.read;

  const draft = props.draft;
  const text = draft?.text ?? saved.text;
  const bytes = draft === undefined ? saved.bytes : instructionsByteLength(text);
  const oversized = bytes > props.warnBytes;
  const overAntigravity = bytes > ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES;
  const removes = draft !== undefined && text.trim() === "" && saved.text !== "";
  // A save from elsewhere refreshes the read; the edits stay and the choice is offered here.
  const changedElsewhere = conflict || (draft !== undefined && saved.updatedAt !== draft.base);

  const save = async (overwrite: boolean) => {
    if (draft === undefined || saving || !props.permitted) return;
    setSaving(true);
    setConflict(false);
    const result = await props.onSave(draft.text, overwrite ? undefined : draft.base);
    setSaving(false);
    if (result._tag === "Success") {
      setWritten({ entry: result.value.entry, over: props.read });
      props.onSaved?.(result.value.entry);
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
    props.onRefresh();
  };

  return (
    <SettingsSection
      title={props.title}
      {...(props.subtitle === undefined ? {} : { footer: props.subtitle })}
    >
      <View className="gap-3 px-4 py-3">
        <AppTextInput
          accessibilityLabel={props.title}
          value={text}
          onChangeText={(next) => props.onDraft(editInstructionsDraft(saved, draft, next))}
          editable={props.permitted && !saving}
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
              oversized || overAntigravity ? "text-warning-foreground" : "text-foreground-muted",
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
            disabled={!props.permitted || draft === undefined || saving}
            loading={saving}
            onPress={() => void save(false)}
          />
        </View>
        {props.onShareSections !== undefined && draft === undefined ? (
          <View className="flex-row justify-start">
            <Button
              label={gt`Share sections…`}
              tone="secondary"
              size="compact"
              disabled={saving}
              onPress={props.onShareSections}
            />
          </View>
        ) : null}
        {oversized ? (
          <Text className="text-xs leading-normal text-warning-foreground">
            {gt`Instructions over ${{ limit: formatCapacity(props.warnBytes, locale, m) }} crowd the agent's context. They still save.`}
          </Text>
        ) : overAntigravity ? (
          <Text className="text-xs leading-normal text-warning-foreground">
            {gt`Instructions over ${{ limit: formatCapacity(ANTIGRAVITY_INSTRUCTIONS_WARN_BYTES, locale, m) }} are truncated by Antigravity.`}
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

function ShareSectionsSheet(props: {
  readonly localText: string;
  readonly sharedText: string;
  readonly onClose: () => void;
  readonly onApply: (result: {
    readonly nextSharedText: string;
    readonly nextLocalText: string;
  }) => Promise<boolean>;
}) {
  const gt = useGT();
  const sections = useMemo(
    () =>
      parseInstructionSections(props.localText, {
        introduction: gt`Introduction`,
        untitled: gt`Untitled section`,
      }),
    [props.localText, gt],
  );
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () =>
      new Set(sections.filter((section) => section.defaultSelected).map((section) => section.id)),
  );
  const [saving, setSaving] = useState(false);

  const toggleSection = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const split = useMemo(
    () =>
      splitInstructionsBySelection({
        sections,
        selectedIds,
        existingSharedText: props.sharedText,
      }),
    [sections, selectedIds, props.sharedText],
  );

  const handleConfirm = async () => {
    if (split.movedCount === 0 || saving) return;
    setSaving(true);
    const ok = await props.onApply({
      nextSharedText: split.nextSharedText,
      nextLocalText: split.nextLocalText,
    });
    setSaving(false);
    if (ok) props.onClose();
  };

  return (
    <Sheet
      title={gt`Share sections across all machines`}
      onClose={props.onClose}
      dismissDisabled={saving}
      opensExpanded
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        <Text className="text-sm leading-normal text-foreground-muted">
          <T>
            Pick which sections from This machine to move into All my machines. Sections mentioning
            hostnames, IPs, ssh, or local paths are unchecked automatically so they stay local.
          </T>
        </Text>
        {sections.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>This machine has no instructions to split yet.</T>
          </Text>
        ) : (
          <ListSection>
            {sections.map((section) => {
              const snippetLines = section.content.split("\n");
              const bodyLines = section.isPreamble ? snippetLines : snippetLines.slice(1);
              const previewText = bodyLines
                .map((line) => line.trim())
                .filter((line) => line.length > 0)
                .slice(0, 2)
                .join(" ");
              return (
                <ListToggleRow
                  key={section.id}
                  label={section.heading}
                  description={
                    section.machineSpecificReasons.length > 0
                      ? gt`Machine-specific: ${{ reasons: section.machineSpecificReasons.join(", ") }}`
                      : previewText
                  }
                  value={selectedIds.has(section.id)}
                  disabled={saving}
                  onValueChange={(next) => toggleSection(section.id, next)}
                />
              );
            })}
          </ListSection>
        )}
        <View className="flex-row justify-end gap-2 pt-2">
          <Button
            label={gt`Cancel`}
            tone="secondary"
            size="compact"
            disabled={saving}
            onPress={props.onClose}
          />
          <Button
            label={
              split.movedCount === 0
                ? gt`Move to All my machines`
                : gt`Move ${{ count: split.movedCount }} to All my machines`
            }
            tone="primary"
            size="compact"
            disabled={saving || split.movedCount === 0}
            loading={saving}
            onPress={() => void handleConfirm()}
          />
        </View>
      </ScrollView>
    </Sheet>
  );
}
