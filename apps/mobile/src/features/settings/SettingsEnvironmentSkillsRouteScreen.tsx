import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { skillProviderSummary } from "@onicode/client-runtime/skills";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@onicode/client-runtime/state/runtime";
import {
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  type ProjectId,
  SKILL_SLUG_PATTERN,
  type SkillFileRead,
  type SkillPreview,
  type SkillRegistryHit,
  type SkillRow,
  type SkillUpdateCheck,
} from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { type ScrollViewInstance, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentPresentation } from "../../state/presentation";
import { offersProfileSync, profileSyncEnvironment } from "../../state/profileSync";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { LabeledConnectionField } from "../connection/ConnectionFormField";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

const INPUT_CLASS = "min-h-11 rounded-xl border-continuous bg-card px-3 text-base text-foreground";

export function SettingsEnvironmentSkillsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  /** Switches apply to this project instead of the environment. */
  readonly projectId?: ProjectId;
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { presentation } = useEnvironmentPresentation(route.params.environmentId);
  const connected = presentation?.connection.phase === "connected";
  const supported = presentation?.serverConfig?.environment.capabilities.skills === true;
  const scrollRef = useRef<ScrollViewInstance>(null);
  return (
    <SettingsScreen title={gt`Skills`}>
      <ScreenScrollView
        ref={scrollRef}
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
        keyboardShouldPersistTaps="handled"
      >
        {!connected ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect to the environment first.</T>
          </Text>
        ) : !supported ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Update Onicode on this environment to manage skills there.</T>
          </Text>
        ) : (
          <Skills
            key={`${route.params.environmentId}:${route.params.projectId ?? ""}`}
            environmentId={route.params.environmentId}
            projectId={route.params.projectId}
            onReveal={() => scrollRef.current?.scrollTo({ y: 0, animated: true })}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** The message for a failed command, or null when it was only interrupted. */
function useFailureText() {
  const m = useMessages();
  return <A, E>(result: AtomCommandResult<A, E>, fallback: string) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
    const cause = squashAtomCommandFailure(result);
    return (cause instanceof Error ? errorDisplayMessage(cause, m) : null) ?? fallback;
  };
}

type Detail =
  | { readonly kind: "view"; readonly file: SkillFileRead }
  | { readonly kind: "update"; readonly check: SkillUpdateCheck };

function Skills({
  environmentId,
  projectId,
  onReveal,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  /** Brings the top of the page, where a skill's file or update opens, into view. */
  readonly onReveal: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const syncCapable = offersProfileSync(presentation?.serverConfig);
  const pendingQuery = useEnvironmentQuery(
    syncCapable ? profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }) : null,
  );
  const pendingSkillApprovals = (pendingQuery.data?.approvals ?? []).filter(
    (entry) => entry.ns === "skill",
  );
  const scope = projectId === undefined ? {} : { projectId };
  const query = useEnvironmentQuery(serverEnvironment.skillsLive({ environmentId, input: scope }));
  const canWrite = useAtomValue(serverEnvironment.skillsInstall.permissionAtom(environmentId));
  const [detail, setDetail] = useState<Detail | null>(null);
  const showDetail = (next: Detail) => {
    setDetail(next);
    onReveal();
  };
  return (
    <>
      {pendingSkillApprovals.length > 0 && projectId === undefined ? (
        <SettingsSection title={gt`Pending sync approval`}>
          <ListActionRow
            icon="exclamationmark.shield"
            label={gt`${{ count: pendingSkillApprovals.length }} synced skills waiting`}
            description={gt`Review synced skills or updates before they become active here.`}
            onPress={() => navigation.navigate("SettingsSyncAttention", { environmentId })}
          />
        </SettingsSection>
      ) : null}
      {detail?.kind === "view" ? (
        <SkillFileSection file={detail.file} onClose={() => setDetail(null)} />
      ) : detail?.kind === "update" ? (
        <SkillUpdateSection
          environmentId={environmentId}
          check={detail.check}
          onClose={() => setDetail(null)}
        />
      ) : null}
      <SettingsSection
        title={gt`Skills`}
        footer={
          projectId === undefined
            ? gt`Every agent gets each skill once. Switches here apply to the whole environment.`
            : gt`Switches here apply to this project and override the environment's.`
        }
      >
        {query.data === null ? (
          query.error === null ? (
            <Text className="px-4 py-3 text-sm text-foreground-muted">{gt`Loading skills…`}</Text>
          ) : (
            <View className="gap-3 px-4 py-3">
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {query.error}
              </Text>
              <Button
                label={gt`Try again`}
                tone="secondary"
                size="compact"
                onPress={query.refresh}
              />
            </View>
          )
        ) : query.data.skills.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>No skills yet. Add one below.</T>
          </Text>
        ) : (
          query.data.skills.map((row) => (
            <SkillListRow
              key={`${row.origin}:${row.mcpServer ?? ""}:${row.name}`}
              environmentId={environmentId}
              projectId={projectId}
              row={row}
              canWrite={canWrite}
              onDetail={showDetail}
            />
          ))
        )}
      </SettingsSection>
      {canWrite && projectId === undefined ? <AddSkill environmentId={environmentId} /> : null}
    </>
  );
}

function sourceLabel(row: SkillRow, gt: ReturnType<typeof useGT>) {
  if (row.origin === "mcp") return gt`MCP: ${{ server: row.mcpServer ?? "" }}`;
  if (row.origin === "native") {
    return row.driver === undefined ? "" : (PROVIDER_DISPLAY_NAMES[row.driver] ?? row.driver);
  }
  if (row.source?._tag === "plugin") return gt`Plugin: ${{ plugin: row.source.pluginName }}`;
  return gt`Onicode`;
}

function SkillListRow({
  environmentId,
  projectId,
  row,
  canWrite,
  onDetail,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly row: SkillRow;
  readonly canWrite: boolean;
  readonly onDetail: (detail: Detail) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const failureText = useFailureText();
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const summary = skillProviderSummary(row, providers ?? null, m);
  const setEnabled = useAtomCommand(serverEnvironment.skillsSetEnabled, { reportFailure: false });
  const read = useAtomCommand(serverEnvironment.skillsRead, { reportFailure: false });
  const checkUpdate = useAtomCommand(serverEnvironment.skillsCheckUpdate, {
    reportFailure: false,
  });
  const importSkill = useAtomCommand(serverEnvironment.skillsImport, { reportFailure: false });
  const remove = useAtomCommand(serverEnvironment.skillsRemove, { reportFailure: false });
  const rollbackSkill = useAtomCommand(profileSyncEnvironment.rollbackSkill, {
    reportFailure: false,
  });
  const canRollback = useAtomValue(
    profileSyncEnvironment.rollbackSkill.permissionAtom(environmentId),
  );
  const { presentation } = useEnvironmentPresentation(environmentId);
  const inProfile = presentation?.serverConfig?.profileId !== undefined;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scope = projectId === undefined ? {} : { projectId };
  const run = async <A, E>(
    action: () => Promise<AtomCommandResult<A, E>>,
    fallback: string,
    onSuccess?: (value: A) => void,
  ) => {
    setPending(true);
    setError(null);
    const result = await action();
    setPending(false);
    if (result._tag === "Success") onSuccess?.(result.value);
    else setError(failureText(result, fallback));
  };

  const owned = row.origin === "onicode" && row.slug !== undefined && row.source?._tag !== "plugin";
  const copyable = row.origin === "native" && row.path !== undefined && row.driver !== undefined;
  const actions: MenuAction[] = [
    { id: "view", title: gt`View SKILL.md`, image: "doc.text" },
    ...(owned && canWrite
      ? [{ id: "update", title: gt`Check for update`, image: "arrow.clockwise" }]
      : []),
    ...(owned && inProfile && canRollback
      ? [{ id: "rollback", title: gt`Roll back synced update`, image: "arrow.uturn.backward" }]
      : []),
    ...(copyable && canWrite
      ? [{ id: "copy", title: gt`Copy to Onicode`, image: "doc.on.doc" }]
      : []),
    ...(owned && canWrite
      ? [
          {
            id: "delete",
            title: gt`Delete`,
            image: "trash",
            attributes: { destructive: true },
          } satisfies MenuAction,
        ]
      : []),
  ];
  const onAction = (id: string) => {
    if (pending) return;
    if (id === "view") {
      void run(
        () => read({ environmentId, input: { name: row.name, ...scope } }),
        gt`Couldn't open ${{ skill: row.name }}.`,
        (file) => onDetail({ kind: "view", file }),
      );
    } else if (id === "update" && row.slug !== undefined) {
      const slug = row.slug;
      void run(
        () => checkUpdate({ environmentId, input: { slug } }),
        gt`Couldn't check ${{ skill: row.name }} for updates.`,
        (check) =>
          check.upToDate
            ? Dialog.alert(gt`${{ skill: row.name }} is up to date`)
            : onDetail({ kind: "update", check }),
      );
    } else if (id === "rollback" && row.slug !== undefined) {
      const skillSlug = row.slug;
      Dialog.confirm({
        title: gt`Roll back ${{ skill: row.name }}?`,
        message: gt`Restores the previous approved version of this synced skill on this machine.`,
        confirmText: gt`Roll back`,
        destructive: true,
        onConfirm: () =>
          void run(
            () => rollbackSkill({ environmentId, input: { skillSlug } }),
            gt`Couldn't roll back ${{ skill: row.name }}.`,
          ),
      });
    } else if (id === "copy" && row.path !== undefined && row.driver !== undefined) {
      const input = { path: row.path, driver: row.driver };
      void run(
        () => importSkill({ environmentId, input }),
        gt`Couldn't copy ${{ skill: row.name }}.`,
      );
    } else if (id === "delete" && row.slug !== undefined) {
      const slug = row.slug;
      Dialog.confirm({
        title: gt`Delete ${{ skill: row.name }}?`,
        message: gt`Onicode deletes its copy, and no agent gets the skill from Onicode again.`,
        confirmText: gt`Delete`,
        cancelText: gt`Cancel`,
        destructive: true,
        onConfirm: () =>
          void run(
            () => remove({ environmentId, input: { slug } }),
            gt`Couldn't delete ${{ skill: row.name }}.`,
          ),
      });
    }
  };
  const description = [sourceLabel(row, gt), row.description].filter(Boolean).join(" · ");
  return (
    <View className="border-t border-border-subtle">
      <View className="flex-row items-center">
        <View className="min-w-0 flex-1">
          {row.origin === "mcp" ? (
            <View className="gap-0.5 px-4 py-3">
              <Text textRole="body" className="text-foreground" numberOfLines={1}>
                {row.name}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                {description}
              </Text>
            </View>
          ) : (
            <ListToggleRow
              label={row.name}
              description={description}
              value={row.settingsEnabled}
              disabled={!canWrite || pending}
              onValueChange={(enabled) =>
                void run(
                  () => setEnabled({ environmentId, input: { name: row.name, enabled, ...scope } }),
                  gt`Couldn't switch ${{ skill: row.name }}.`,
                )
              }
            />
          )}
        </View>
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt`${{ skill: row.name }} options`}
          title={row.name}
          actions={actions}
          onPressAction={({ nativeEvent }) => onAction(nativeEvent.event)}
        >
          <ControlPill
            icon="ellipsis"
            accessibilityLabel={gt`${{ skill: row.name }} options`}
            disabled={pending}
          />
        </Menu>
        <View className="w-3" />
      </View>
      {summary.length === 0 ? null : (
        <Text textRole="footnote" className="px-4 pb-3 text-foreground-muted">
          {summary}
        </Text>
      )}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {error}
        </Text>
      )}
    </View>
  );
}

function SkillFileSection({
  file,
  onClose,
}: {
  readonly file: SkillFileRead;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  return (
    <SettingsSection title={file.name} footer={file.directory}>
      <Text selectable className="px-4 py-3 font-mono text-xs text-foreground">
        {file.text}
      </Text>
      {file.files.length > 0 ? (
        <Text selectable textRole="footnote" className="px-4 pb-3 text-foreground-muted">
          {gt`Other files: ${{ files: file.files.join(", ") }}`}
        </Text>
      ) : null}
      <View className="px-4 pb-3">
        <Button label={gt`Close`} tone="secondary" size="compact" onPress={onClose} />
      </View>
    </SettingsSection>
  );
}

function SkillUpdateSection({
  environmentId,
  check,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly check: SkillUpdateCheck;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const failureText = useFailureText();
  const apply = useAtomCommand(serverEnvironment.skillsApplyUpdate, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (check.token === undefined) return;
    setPending(true);
    const result = await apply({ environmentId, input: { slug: check.slug, token: check.token } });
    setPending(false);
    if (result._tag === "Success") onClose();
    else setError(failureText(result, gt`Couldn't update ${{ skill: check.slug }}.`));
  };
  return (
    <SettingsSection
      title={gt`Update ${{ skill: check.slug }}`}
      footer={gt`Nothing changes until you apply it.`}
    >
      {check.files.map((file) => (
        <View key={file.path} className="gap-1 border-t border-border-subtle px-4 py-3">
          <Text textRole="footnote" className="font-oni-medium text-foreground">
            {file.status === "added"
              ? gt`Added: ${{ file: file.path }}`
              : file.status === "removed"
                ? gt`Removed: ${{ file: file.path }}`
                : gt`Changed: ${{ file: file.path }}`}
          </Text>
          {file.diff === undefined ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {file.binary ? gt`Binary file` : gt`Too large to show`}
            </Text>
          ) : (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {file.diff}
            </Text>
          )}
        </View>
      ))}
      {error === null ? null : (
        <Text accessibilityRole="alert" className="px-4 pb-2 text-danger-foreground">
          {error}
        </Text>
      )}
      <View className="flex-row gap-2 px-4 py-3">
        <Button label={gt`Cancel`} tone="secondary" size="compact" onPress={onClose} />
        <Button
          label={gt`Apply update`}
          tone="primary"
          size="compact"
          loading={pending}
          onPress={() => void submit()}
        />
      </View>
    </SettingsSection>
  );
}

function AddSkill({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const failureText = useFailureText();
  const previewSource = useAtomCommand(serverEnvironment.skillsPreview, { reportFailure: false });
  const search = useAtomCommand(serverEnvironment.skillsSearch, { reportFailure: false });
  const install = useAtomCommand(serverEnvironment.skillsInstall, { reportFailure: false });
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ReadonlyArray<SkillRegistryHit> | null>(null);
  const [preview, setPreview] = useState<SkillPreview | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [rename, setRename] = useState<Readonly<Record<string, string>>>({});
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = async (from: string) => {
    if (from.trim().length === 0) return;
    setPending(true);
    setError(null);
    const result = await previewSource({ environmentId, input: { source: from.trim() } });
    setPending(false);
    if (result._tag !== "Success") {
      setError(failureText(result, gt`Couldn't read that source.`));
      return;
    }
    setPreview(result.value);
    setChosen(new Set(result.value.skills.map((skill) => skill.name)));
    setRename({});
  };
  const find = async () => {
    if (query.trim().length === 0) return;
    setPending(true);
    setError(null);
    const result = await search({ environmentId, input: { query: query.trim() } });
    setPending(false);
    if (result._tag === "Success") setHits(result.value.skills);
    else setError(failureText(result, gt`Couldn't search skills.sh.`));
  };
  // An unchecked skill's field is hidden, so only chosen skills' new names count.
  const chosenRename = Object.fromEntries(
    Object.entries(rename).filter(([name]) => chosen.has(name)),
  );
  const invalidRename = Object.values(chosenRename).some((slug) => !SKILL_SLUG_PATTERN.test(slug));
  const submit = async () => {
    if (preview === null || chosen.size === 0 || invalidRename) return;
    setPending(true);
    setError(null);
    const result = await install({
      environmentId,
      input: {
        token: preview.token,
        skills: [...chosen],
        ...(Object.keys(chosenRename).length === 0 ? {} : { rename: chosenRename }),
      },
    });
    setPending(false);
    if (result._tag !== "Success") {
      setError(failureText(result, gt`Couldn't add the skills.`));
      return;
    }
    setPreview(null);
    setSource("");
    setHits(null);
  };

  if (preview !== null) {
    return (
      <SettingsSection
        title={gt`Choose skills to add`}
        footer={gt`Every agent in this environment gets them.`}
      >
        {preview.skills.map((skill) => (
          <View key={skill.name} className="border-t border-border-subtle">
            <ListToggleRow
              label={skill.name}
              description={skill.description}
              value={chosen.has(skill.name)}
              onValueChange={(on) =>
                setChosen((current) => {
                  const next = new Set(current);
                  if (on) next.add(skill.name);
                  else next.delete(skill.name);
                  return next;
                })
              }
            />
            {skill.slugTaken && chosen.has(skill.name) ? (
              <LabeledConnectionField
                className="px-4 pb-3"
                label={gt`Onicode already has ${{ skill: skill.slug }}. Add this one as`}
              >
                <AppTextInput
                  accessibilityLabel={gt`New name for ${{ skill: skill.name }}`}
                  className={INPUT_CLASS}
                  placeholder={`${skill.slug}-2`}
                  autoCapitalize="none"
                  autoCorrect={false}
                  value={rename[skill.name] ?? ""}
                  onChangeText={(value) =>
                    setRename((current) => {
                      const next = { ...current };
                      if (value.length === 0) delete next[skill.name];
                      else next[skill.name] = value;
                      return next;
                    })
                  }
                />
              </LabeledConnectionField>
            ) : null}
          </View>
        ))}
        {invalidRename ? (
          <Text accessibilityRole="alert" className="px-4 pb-2 text-danger-foreground">
            <T>Use lowercase letters, digits, - and _, starting with a letter or digit.</T>
          </Text>
        ) : null}
        {error === null ? null : (
          <Text accessibilityRole="alert" className="px-4 pb-2 text-danger-foreground">
            {error}
          </Text>
        )}
        <View className="flex-row gap-2 px-4 py-3">
          <Button
            label={gt`Back`}
            tone="secondary"
            size="compact"
            onPress={() => setPreview(null)}
          />
          <Button
            label={gt`Add skills`}
            tone="primary"
            size="compact"
            loading={pending}
            disabled={chosen.size === 0 || invalidRename}
            onPress={() => void submit()}
          />
        </View>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title={gt`Add a skill`}
      footer={gt`From a git repository, the skills.sh registry, or a folder on this environment.`}
    >
      <View className="gap-3 px-4 py-3">
        <LabeledConnectionField label={gt`Source`}>
          <AppTextInput
            accessibilityLabel={gt`Source`}
            className={INPUT_CLASS}
            // oxlint-disable-next-line onicode/no-untranslated-copy -- example sources, which stay English
            placeholder="owner/repo or https://…"
            autoCapitalize="none"
            autoCorrect={false}
            value={source}
            onChangeText={setSource}
            onSubmitEditing={() => void load(source)}
            returnKeyType="go"
            editable={!pending}
          />
        </LabeledConnectionField>
        <Button
          label={gt`Preview`}
          tone="secondary"
          fullWidth
          loading={pending}
          disabled={source.trim().length === 0}
          onPress={() => void load(source)}
        />
        <LabeledConnectionField label={gt`Search skills.sh`}>
          <AppTextInput
            accessibilityLabel={gt`Search skills.sh`}
            className={INPUT_CLASS}
            autoCapitalize="none"
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={() => void find()}
            returnKeyType="search"
            editable={!pending}
          />
        </LabeledConnectionField>
        <Button
          label={gt`Search`}
          tone="secondary"
          fullWidth
          loading={pending}
          disabled={query.trim().length === 0}
          onPress={() => void find()}
        />
        {hits === null ? null : hits.length === 0 ? (
          <Text className="text-sm text-foreground-muted">
            <T>No skills match.</T>
          </Text>
        ) : (
          hits.map((hit) => (
            <View key={hit.source} className="flex-row items-center gap-2">
              <View className="min-w-0 flex-1">
                <Text textRole="body" className="text-foreground" numberOfLines={1}>
                  {hit.name}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {hit.source}
                </Text>
              </View>
              <Button
                label={gt`Preview`}
                tone="text"
                size="compact"
                disabled={pending}
                onPress={() => {
                  setSource(hit.source);
                  void load(hit.source);
                }}
              />
            </View>
          ))
        )}
        {error === null ? null : (
          <Text accessibilityRole="alert" className="text-danger-foreground">
            {error}
          </Text>
        )}
      </View>
    </SettingsSection>
  );
}
