import { useAtomValue } from "@effect/atom-react";
import type { AtomCommandResult } from "@onicode/client-runtime/state/runtime";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  PLUGIN_PROVIDER_GROUPS,
  type PluginConfigDraft,
  pluginConfigClearable,
  pluginConfigDraft,
  pluginConfigInput,
  pluginConfigMissing,
  pluginDeliveryRows,
  pluginNativeAttention,
  pluginNativeChangeNote,
  pluginSurfaceSummary,
  pluginSourceFromInput,
  type PluginSourceProblem,
  pluginStagingHolder,
} from "@onicode/client-runtime/plugins";
import type {
  EnvironmentId,
  PluginDelivery,
  PluginId,
  PluginInspection,
  PluginList,
  PluginNativeEntry,
  PluginNativeProvider,
  PluginProviderGroup,
  PluginSource,
  PluginStagingId,
  PluginSummary,
  PluginSurfaceName,
  PluginUserConfigField,
  PluginUserConfigValue,
} from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { msg, T, useGT, useMessages, plural, part } from "gt-react-native";
import { type ReactNode, useEffect, useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentPresentation } from "../../state/presentation";
import { offersProfileSync, profileSyncEnvironment } from "../../state/profileSync";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

/** Settings → Environment → Plugins: what every agent on the environment gets from plugins. */
export function SettingsEnvironmentPluginsRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const { environmentId } = route.params;
  return (
    <SettingsScreen title={gt`Plugins`}>
      <PluginsPage key={environmentId} environmentId={environmentId}>
        {(list) => <InstalledPlugins environmentId={environmentId} list={list} />}
      </PluginsPage>
    </SettingsScreen>
  );
}

/** One installed plugin: on or off, its settings, its update and its removal. */
export function SettingsEnvironmentPluginRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly pluginId: PluginId }>) {
  const gt = useGT();
  const { environmentId, pluginId } = route.params;
  return (
    <SettingsScreen title={gt`Plugin`}>
      <PluginsPage key={`${environmentId}\n${pluginId}`} environmentId={environmentId}>
        {(list) => {
          const plugin = list.plugins.find((entry) => entry.id === pluginId);
          return plugin === undefined ? (
            <Text className="px-2 text-base text-foreground-muted">
              <T>This plugin is no longer installed.</T>
            </Text>
          ) : (
            <PluginDetail environmentId={environmentId} plugin={plugin} />
          );
        }}
      </PluginsPage>
    </SettingsScreen>
  );
}

/** Adding a plugin from a folder or a Git URL, reviewed before it is installed. */
export function SettingsEnvironmentPluginAddRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const { environmentId } = route.params;
  return (
    <SettingsScreen title={gt`Add plugin`}>
      <PluginsPage key={environmentId} environmentId={environmentId}>
        {() => <PluginAdd environmentId={environmentId} />}
      </PluginsPage>
    </SettingsScreen>
  );
}

function PluginsPage({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: (list: PluginList) => ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const supported = presentation?.serverConfig?.environment.capabilities.plugins === true;
  return (
    <ScreenScrollView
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
          <T>Update Onicode on this environment to install plugins there.</T>
        </Text>
      ) : (
        <PluginsQuery environmentId={environmentId}>{children}</PluginsQuery>
      )}
    </ScreenScrollView>
  );
}

function PluginsQuery({
  environmentId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: (list: PluginList) => ReactNode;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(serverEnvironment.pluginsLive({ environmentId, input: {} }));
  if (query.data !== null) return children(query.data);
  if (query.error === null) {
    return (
      <Text accessibilityRole="progressbar" className="px-2 text-base text-foreground-muted">
        <T>Loading plugins…</T>
      </Text>
    );
  }
  return (
    <SettingsSection title={gt`Plugins`}>
      <View className="gap-3 p-4">
        <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
          {query.error}
        </Text>
        <Button label={gt`Try again`} onPress={() => query.refresh()} />
      </View>
    </SettingsSection>
  );
}

function InstalledPlugins({
  environmentId,
  list,
}: {
  readonly environmentId: EnvironmentId;
  readonly list: PluginList;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { presentation } = useEnvironmentPresentation(environmentId);
  const syncCapable = offersProfileSync(presentation?.serverConfig);
  const pendingQuery = useEnvironmentQuery(
    syncCapable ? profileSyncEnvironment.pendingApprovals({ environmentId, input: {} }) : null,
  );
  const pendingPluginApprovals = (pendingQuery.data?.approvals ?? []).filter(
    (entry) => entry.ns === "plugin",
  );
  const canManage = useAtomValue(serverEnvironment.installPlugin.permissionAtom(environmentId));
  const attention = pluginNativeAttention(list);
  return (
    <>
      <Text className="px-2 text-sm leading-5 text-foreground-muted">
        <T>
          Skills, commands, subagents, hooks, rules and MCP servers in one package. Every agent on
          this environment gets what its provider supports.
        </T>
      </Text>
      {pendingPluginApprovals.length > 0 ? (
        <SettingsSection title={gt`Pending sync approval`}>
          <ListActionRow
            icon="exclamationmark.shield"
            label={gt`${{ count: pendingPluginApprovals.length }} synced plugins waiting`}
            description={gt`Review and approve synced plugins before they run on this machine.`}
            onPress={() => navigation.navigate("SettingsSyncAttention", { environmentId })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt`Installed`}>
        {list.plugins.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>
              No plugins yet. Plugins you installed in Claude Code, Codex, Cursor or Antigravity
              show up here on their own.
            </T>
          </Text>
        ) : (
          list.plugins.map((plugin) => {
            const baseDescription =
              plugin.missingConfig.length > 0
                ? gt`Needs settings before its servers start.`
                : (pluginNativeChangeNote(plugin, m) ??
                  (plugin.enabled ? (plugin.description ?? gt`On`) : gt`Off`));
            const syncedNote =
              plugin.syncedFrom !== undefined
                ? gt`Synced from ${{ machine: plugin.syncedFrom.label }}`
                : null;
            return (
              <ListActionRow
                key={plugin.id}
                icon="cube"
                label={
                  plugin.version === undefined ? plugin.name : `${plugin.name} ${plugin.version}`
                }
                description={
                  syncedNote !== null ? `${syncedNote} · ${baseDescription}` : baseDescription
                }
                onPress={() =>
                  navigation.navigate("SettingsEnvironmentPlugin", {
                    environmentId,
                    pluginId: plugin.id,
                  })
                }
              />
            );
          })
        )}
        {canManage ? (
          <ListActionRow
            icon="plus"
            label={gt`Add plugin`}
            onPress={() => navigation.navigate("SettingsEnvironmentPluginAdd", { environmentId })}
          />
        ) : null}
      </SettingsSection>
      {canManage ? <NativePlugins environmentId={environmentId} entries={attention} /> : null}
    </>
  );
}

function NativePlugins({
  environmentId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PluginNativeEntry>;
}) {
  const gt = useGT();
  const m = useMessages();
  const rescan = useAtomCommand(serverEnvironment.rescanNativePlugins, { reportFailure: false });
  const importNative = useAtomCommand(serverEnvironment.importNativePlugin, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async <A, E>(key: string, action: () => Promise<AtomCommandResult<A, E>>) => {
    setBusy(key);
    setError(null);
    const result = await action();
    setBusy(null);
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
  };
  return (
    <SettingsSection
      title={gt`Installed by your agents`}
      footer={gt`Onicode copies the plugins Claude Code, Codex, Cursor and Antigravity installed, and turns their own copies off so each agent loads a plugin once. Grok Build still loads Cursor's own copies. Their files stay as they are.`}
    >
      {entries.map((entry) => (
        <ListActionRow
          key={`${entry.provider}\n${entry.nativeId}`}
          icon={entry.state === "failed" ? "exclamationmark.triangle" : "tray.and.arrow.down"}
          label={
            entry.state === "dismissed"
              ? gt`Import ${{ name: entry.name }}`
              : entry.state === "duplicate"
                ? entry.name
                : gt`Try ${{ name: entry.name }} again`
          }
          description={nativeEntryText(entry, gt)}
          disabled={entry.state === "duplicate" || busy !== null}
          loading={busy === entry.nativeId}
          onPress={() =>
            void run(entry.nativeId, () =>
              importNative({
                environmentId,
                input: { nativeId: entry.nativeId, provider: entry.provider },
              }),
            )
          }
        />
      ))}
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Look again`}
        disabled={busy !== null}
        loading={busy === "rescan"}
        onPress={() => void run("rescan", () => rescan({ environmentId, input: {} }))}
      />
      {error === null ? null : (
        <Text
          selectable
          accessibilityRole="alert"
          className="px-4 py-3 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      )}
    </SettingsSection>
  );
}

function nativeEntryText(entry: PluginNativeEntry, gt: ReturnType<typeof useGT>): string {
  const from = gt`From ${{ provider: nativeProviderName(entry.provider) }}.`;
  switch (entry.state) {
    case "dismissed":
      return entry.provider === "cursor"
        ? `${from} ${gt`You uninstalled it here. Grok Build still loads its own copy.`}`
        : `${from} ${gt`You uninstalled it here, so its own copy stays off.`}`;
    case "duplicate":
      return entry.provider === "cursor"
        ? `${from} ${gt`Another plugin with this name is installed. Grok Build still loads its own copy.`}`
        : `${from} ${gt`Another plugin with this name is installed, so its own copy stays off.`}`;
    case "failed":
    case "imported":
      return `${from} ${entry.detail ?? gt`Couldn't read it.`}`;
  }
}

function nativeProviderName(provider: PluginNativeProvider): string {
  switch (provider) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "antigravity":
      return "Antigravity";
  }
}

function sourceText(source: PluginSource, gt: ReturnType<typeof useGT>): string {
  switch (source.type) {
    case "local":
      return source.path;
    case "git":
      return `${source.url}${source.ref === undefined ? "" : `@${source.ref}`}${
        source.subdir === undefined ? "" : ` (${source.subdir})`
      }`;
    case "native":
      return gt`Imported from ${{ provider: nativeProviderName(source.provider) }}`;
  }
}

type UpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "fetching" }
  | { readonly kind: "current" }
  | { readonly kind: "review"; readonly inspection: PluginInspection };

function PluginDetail({
  environmentId,
  plugin,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canManage = useAtomValue(serverEnvironment.installPlugin.permissionAtom(environmentId));
  const setEnabled = useAtomCommand(serverEnvironment.setPluginEnabled, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.uninstallPlugin, { reportFailure: false });
  const checkUpdate = useAtomCommand(serverEnvironment.checkPluginUpdate, { reportFailure: false });
  const [busy, setBusy] = useState<"toggle" | "uninstall" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateState>({ kind: "idle" });
  const staging = useDiscardOnLeave(environmentId);

  const toggle = async (enabled: boolean) => {
    setBusy("toggle");
    setError(null);
    const result = await setEnabled({ environmentId, input: { id: plugin.id, enabled } });
    setBusy(null);
    if (result._tag === "Failure") setError(formatEnvironmentQueryError(result.cause, m));
  };

  const fetchUpdate = async () => {
    setUpdate({ kind: "fetching" });
    setError(null);
    const result = await checkUpdate({ environmentId, input: { id: plugin.id } });
    if (result._tag === "Failure") {
      setUpdate({ kind: "idle" });
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (result.value.update?.changed !== true) {
      staging.discard(result.value.stagingId);
      setUpdate({ kind: "current" });
      return;
    }
    if (staging.hold(result.value.stagingId)) {
      setUpdate({ kind: "review", inspection: result.value });
    }
  };

  const confirmUninstall = () =>
    Dialog.confirm({
      title: gt`Uninstall ${{ name: plugin.name }}?`,
      message:
        plugin.source.type === "native" && plugin.source.provider === "cursor"
          ? gt`Its files, its data and its stored settings are deleted here. Grok Build still loads the copy Cursor installed.`
          : plugin.source.type === "native"
            ? gt`Its files, its data and its stored settings are deleted here. The copy its provider installed stays off until you import it again.`
            : gt`Its files, its data and its stored settings are deleted.`,
      confirmText: gt`Uninstall`,
      destructive: true,
      onConfirm: () => {
        void (async () => {
          setBusy("uninstall");
          setError(null);
          const result = await uninstall({ environmentId, input: { id: plugin.id } });
          setBusy(null);
          if (result._tag === "Failure") {
            setError(formatEnvironmentQueryError(result.cause, m));
            return;
          }
          navigation.goBack();
        })();
      },
    });

  if (update.kind === "review") {
    return (
      <PluginReviewForm
        environmentId={environmentId}
        inspection={update.inspection}
        updating={plugin}
        onCancel={() => {
          staging.drop();
          setUpdate({ kind: "idle" });
        }}
        onDone={() => {
          staging.release();
          setUpdate({ kind: "idle" });
        }}
      />
    );
  }

  const surfaceSummary = pluginSurfaceSummary(plugin.surfaces, m);
  const nativeNote = pluginNativeChangeNote(plugin, m);
  return (
    <>
      <SettingsSection
        title={plugin.version === undefined ? plugin.name : `${plugin.name} ${plugin.version}`}
        footer={sourceText(plugin.source, gt)}
      >
        {plugin.description === undefined ? null : (
          <Text className="px-4 py-3 text-sm text-foreground-muted">{plugin.description}</Text>
        )}
        <ListToggleRow
          icon="bolt.circle"
          label={gt`Use this plugin`}
          description={surfaceSummary === "" ? undefined : surfaceSummary}
          value={plugin.enabled}
          disabled={!canManage || busy !== null}
          onValueChange={(enabled) => void toggle(enabled)}
        />
      </SettingsSection>
      {plugin.warnings.length === 0 &&
      plugin.missingConfig.length === 0 &&
      nativeNote === null ? null : (
        <SettingsSection title={gt`Warnings`}>
          {nativeNote === null ? null : (
            <Text className="px-4 py-3 text-sm text-warning-foreground">{nativeNote}</Text>
          )}
          {plugin.missingConfig.length === 0 ? null : (
            <Text className="px-4 py-3 text-sm text-warning-foreground">
              <T>Needs settings before its servers start.</T>
            </Text>
          )}
          {plugin.warnings.map((warning) => (
            <Text key={warning} className="px-4 py-3 text-sm text-warning-foreground">
              {warning}
            </Text>
          ))}
        </SettingsSection>
      )}
      {canManage && plugin.userConfigFields.length > 0 ? (
        <PluginSettings environmentId={environmentId} plugin={plugin} />
      ) : null}
      {canManage ? (
        <SettingsSection
          title={gt`Manage`}
          footer={
            update.kind === "current" ? gt`It's up to date: its source has nothing new.` : undefined
          }
        >
          <ListActionRow
            icon="arrow.down.circle"
            label={gt`Check for update`}
            disabled={busy !== null}
            loading={update.kind === "fetching"}
            onPress={() => void fetchUpdate()}
          />
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Uninstall`}
            disabled={busy !== null || update.kind === "fetching"}
            loading={busy === "uninstall"}
            onPress={confirmUninstall}
          />
        </SettingsSection>
      ) : null}
      {error === null ? null : (
        <Text selectable accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
    </>
  );
}

/**
 * Holds the copy a review fetched and drops it when the screen closes unconfirmed, including one
 * that lands after a back swipe, so none stays staged until it expires.
 */
function useDiscardOnLeave(environmentId: EnvironmentId) {
  const discardStaging = useAtomCommand(serverEnvironment.discardPluginReview, {
    reportFailure: false,
  });
  const discard = (stagingId: PluginStagingId) =>
    void discardStaging({ environmentId, input: { stagingId } });
  const [staging] = useState(() => pluginStagingHolder(discard));
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- drops the server's staged copy when the screen unmounts mid-review.
  useEffect(() => {
    staging.open();
    return () => staging.close();
  }, [staging]);
  return { ...staging, discard };
}

function PluginAdd({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const inspect = useAtomCommand(serverEnvironment.inspectPlugin, { reportFailure: false });
  const staging = useDiscardOnLeave(environmentId);
  const [location, setLocation] = useState("");
  const [ref, setRef] = useState("");
  const [subdir, setSubdir] = useState("");
  const [problem, setProblem] = useState<PluginSourceProblem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inspection, setInspection] = useState<PluginInspection | null>(null);

  const review = async () => {
    const parsed = pluginSourceFromInput({ location, ref, subdir });
    if ("problem" in parsed) {
      setProblem(parsed.problem);
      return;
    }
    setProblem(null);
    setError(null);
    setBusy(true);
    const result = await inspect({ environmentId, input: { source: parsed.source } });
    setBusy(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    if (result.value.update !== undefined) {
      staging.discard(result.value.stagingId);
      setError(
        gt`${{ name: result.value.name }} is already installed. Check it for an update instead.`,
      );
      return;
    }
    if (staging.hold(result.value.stagingId)) setInspection(result.value);
  };

  if (inspection !== null) {
    return (
      <PluginReviewForm
        environmentId={environmentId}
        inspection={inspection}
        onCancel={() => {
          staging.drop();
          setInspection(null);
        }}
        onDone={() => {
          staging.release();
          navigation.goBack();
        }}
      />
    );
  }
  const typed = pluginSourceFromInput({ location });
  const isGit = "source" in typed && typed.source.type === "git";
  return (
    <>
      <Text className="px-2 text-sm leading-5 text-foreground-muted">
        <T>
          From a folder on this environment or a Git repository. Nothing runs until you review it.
        </T>
      </Text>
      <SettingsSection title={gt`Source`}>
        <View className="gap-3 p-4">
          <FieldLabel label={gt`Folder or Git URL`} />
          <AppTextInput
            value={location}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="https://github.com/owner/repo"
            onChangeText={setLocation}
          />
          {problem === null ? null : (
            <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
              {m(SOURCE_PROBLEMS[problem])}
            </Text>
          )}
          {isGit ? (
            <>
              <FieldLabel label={gt`Branch, tag or commit`} />
              <AppTextInput
                value={ref}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={gt`Default branch`}
                onChangeText={setRef}
              />
              <FieldLabel label={gt`Folder in the repository`} />
              <AppTextInput
                value={subdir}
                autoCapitalize="none"
                autoCorrect={false}
                placeholder={gt`Repository root`}
                onChangeText={setSubdir}
              />
            </>
          ) : null}
          {error === null ? null : (
            <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
              {error}
            </Text>
          )}
          <Button
            label={gt`Review`}
            tone="primary"
            fullWidth
            loading={busy}
            disabled={busy}
            onPress={() => void review()}
          />
        </View>
      </SettingsSection>
    </>
  );
}

const SOURCE_PROBLEMS: Readonly<Record<PluginSourceProblem, string>> = {
  empty: msg("Enter a folder's full path or a Git URL."),
  homePath: msg("Write the folder's full path, without ~."),
  relativePath: msg("Enter the folder's full path, starting with /."),
};

function FieldLabel({ label }: { readonly label: string }) {
  return (
    <Text textRole="footnote" className="font-oni-medium text-foreground">
      {label}
    </Text>
  );
}

/** The review an install or update is confirmed from. */
function PluginReviewForm({
  environmentId,
  inspection,
  updating,
  onCancel,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly inspection: PluginInspection;
  /** The installed plugin this review updates. */
  readonly updating?: PluginSummary;
  readonly onCancel: () => void;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const install = useAtomCommand(serverEnvironment.installPlugin, { reportFailure: false });
  const applyUpdate = useAtomCommand(serverEnvironment.applyPluginUpdate, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState<PluginConfigDraft>(() =>
    pluginConfigDraft(inspection.userConfigFields),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const adding = updating === undefined;
  const missing =
    adding && attempted ? pluginConfigMissing(inspection.userConfigFields, draft) : [];
  const change = inspection.update;
  const runs = change === undefined ? inspection.executables : change.executablesAdded;
  const changedFiles =
    change === undefined
      ? []
      : [
          ...change.added.map((file) => gt`Added ${{ file }}`),
          ...change.modified.map((file) => gt`Changed ${{ file }}`),
          ...change.removed.map((file) => gt`Removed ${{ file }}`),
        ];

  const confirm = async () => {
    setAttempted(true);
    if (adding && pluginConfigMissing(inspection.userConfigFields, draft).length > 0) return;
    setSaving(true);
    setError(null);
    const result = adding
      ? await install({
          environmentId,
          input: {
            stagingId: inspection.stagingId,
            userConfig: pluginConfigInput(inspection.userConfigFields, draft),
          },
        })
      : await applyUpdate({
          environmentId,
          input: { id: updating.id, stagingId: inspection.stagingId },
        });
    setSaving(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    onDone();
  };

  const title = adding
    ? gt`Install ${{ name: inspection.version === undefined ? inspection.name : `${inspection.name} ${inspection.version}` }}?`
    : inspection.version === undefined
      ? gt`Update ${{ name: inspection.name }}?`
      : gt`Update ${{ name: inspection.name }} to ${{ version: inspection.version }}?`;

  return (
    <>
      <View className="gap-1 px-2">
        <Text textRole="headline" className="text-foreground">
          {title}
        </Text>
        {inspection.description === undefined ? null : (
          <Text className="text-sm text-foreground-muted">{inspection.description}</Text>
        )}
      </View>
      <SettingsSection
        title={
          change === undefined
            ? gt`It runs these on this machine`
            : gt`It newly runs these on this machine`
        }
      >
        {runs.length === 0 ? (
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>Nothing: it has no hooks, servers or programs.</T>
          </Text>
        ) : (
          runs.map((line) => (
            <Text key={line} selectable className="px-4 py-2 font-mono text-xs text-foreground">
              {line}
            </Text>
          ))
        )}
      </SettingsSection>
      {change === undefined ? null : (
        <SettingsSection title={gt`Changed files`}>
          {changedFiles.map((line) => (
            <Text key={line} selectable className="px-4 py-2 font-mono text-xs text-foreground">
              {line}
            </Text>
          ))}
        </SettingsSection>
      )}
      <PluginDeliveryList inspection={inspection} />
      <SettingsSection
        title={gt`${plural({ count: inspection.fileCount }, { one: part`${{ count: inspection.fileCount }} file, ${{ size: formatBytes(inspection.totalBytes, locale, m) }}`, other: part`${{ count: inspection.fileCount }} files, ${{ size: formatBytes(inspection.totalBytes, locale, m) }}` })}`}
      >
        {inspection.files.slice(0, 200).map((file) => (
          <Text
            key={file.path}
            selectable
            className="px-4 py-1.5 font-mono text-xs text-foreground"
          >
            {file.executable ? `${file.path} · ${gt`runs`}` : file.path}
          </Text>
        ))}
      </SettingsSection>
      {inspection.warnings.length === 0 ? null : (
        <SettingsSection title={gt`Warnings`}>
          {inspection.warnings.map((warning) => (
            <Text key={warning} className="px-4 py-3 text-sm text-warning-foreground">
              {warning}
            </Text>
          ))}
        </SettingsSection>
      )}
      {adding && inspection.userConfigFields.length > 0 ? (
        <SettingsSection title={gt`Settings`}>
          <PluginConfigFields
            fields={inspection.userConfigFields}
            draft={draft}
            onChange={setDraft}
            missing={missing}
          />
        </SettingsSection>
      ) : null}
      {error === null ? null : (
        <Text selectable accessibilityRole="alert" className="px-2 text-sm text-danger-foreground">
          {error}
        </Text>
      )}
      <View className="gap-3">
        <Button
          label={adding ? gt`Install` : gt`Update`}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={saving}
          onPress={() => void confirm()}
        />
        <Button
          label={gt`Cancel`}
          tone="secondary"
          fullWidth
          disabled={saving}
          onPress={onCancel}
        />
      </View>
    </>
  );
}

const OTHER_AGENTS = msg("Other agents");

const SURFACE_NAMES: Readonly<Record<PluginSurfaceName, string>> = {
  mcpServers: msg("MCP servers"),
  skills: msg("Skills"),
  commands: msg("Commands"),
  agents: msg("Subagents"),
  hooks: msg("Hooks"),
  rules: msg("Rules"),
  lspServers: msg("Language servers"),
  outputStyles: msg("Output styles"),
  monitors: msg("Monitors"),
  bin: msg("Programs on PATH"),
};

const DELIVERY_NAMES: Readonly<Record<PluginDelivery, string>> = {
  native: msg("Yes"),
  converted: msg("Converted"),
  onicode: msg("Through Onicode"),
  none: msg("No"),
};

function PluginDeliveryList({ inspection }: { readonly inspection: PluginInspection }) {
  const gt = useGT();
  const m = useMessages();
  const rows = pluginDeliveryRows(inspection.surfaces);
  if (rows.length === 0) return null;
  const name = (group: PluginProviderGroup) => {
    switch (group) {
      case "claude":
        return "Claude";
      case "codex":
        return "Codex";
      case "antigravity":
        return "Antigravity";
      case "other":
        return m(OTHER_AGENTS);
    }
  };
  return (
    <SettingsSection title={gt`What each agent gets`}>
      {rows.map((row) => (
        <View key={row.surface} className="gap-1 border-t border-border-subtle px-4 py-3">
          <Text textRole="body" className="text-foreground">
            {m(SURFACE_NAMES[row.surface])}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
            {row.names.join(", ")}
          </Text>
          <Text textRole="footnote" className="text-foreground-muted">
            {PLUGIN_PROVIDER_GROUPS.map(
              (group) => `${name(group)}: ${m(DELIVERY_NAMES[row.delivery[group]])}`,
            ).join(" · ")}
          </Text>
        </View>
      ))}
    </SettingsSection>
  );
}

function PluginConfigFields({
  fields,
  draft,
  onChange,
  missing,
  values = {},
  cleared = [],
  onClearedChange,
}: {
  readonly fields: ReadonlyArray<PluginUserConfigField>;
  readonly draft: PluginConfigDraft;
  readonly onChange: (draft: PluginConfigDraft) => void;
  readonly missing: ReadonlyArray<string>;
  readonly values?: Readonly<Record<string, PluginUserConfigValue>>;
  /** Sensitive settings whose stored value goes on save. */
  readonly cleared?: ReadonlyArray<string>;
  readonly onClearedChange?: (cleared: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  return fields.map((field) => {
    const value = draft[field.key];
    if (field.type === "boolean") {
      return (
        <ListToggleRow
          key={field.key}
          label={field.title}
          {...(field.description === undefined ? {} : { description: field.description })}
          value={value === true}
          onValueChange={(checked) => onChange({ ...draft, [field.key]: checked })}
        />
      );
    }
    const current = values[field.key];
    const stored = typeof current === "object" && current.stored;
    const clearing = cleared.includes(field.key);
    return (
      <View key={field.key} className="gap-2 border-t border-border-subtle p-4">
        <FieldLabel label={field.title} />
        <AppTextInput
          value={typeof value === "string" ? value : ""}
          secureTextEntry={field.sensitive}
          keyboardType={field.type === "number" ? "numeric" : "default"}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={
            !stored
              ? undefined
              : clearing
                ? gt`Removed when you save.`
                : gt`Stored. Leave empty to keep it.`
          }
          onChangeText={(text) => onChange({ ...draft, [field.key]: text })}
        />
        {onClearedChange !== undefined && pluginConfigClearable(field, values) ? (
          <View className="flex-row">
            <Button
              label={clearing ? gt`Keep stored value` : gt`Clear`}
              tone="secondary"
              size="compact"
              onPress={() =>
                onClearedChange(
                  clearing ? cleared.filter((key) => key !== field.key) : [...cleared, field.key],
                )
              }
            />
          </View>
        ) : null}
        {field.description === undefined ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {field.description}
          </Text>
        )}
        {missing.includes(field.key) ? (
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            <T>Enter a value.</T>
          </Text>
        ) : null}
      </View>
    );
  });
}

function PluginSettings({
  environmentId,
  plugin,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
}) {
  const gt = useGT();
  const m = useMessages();
  const save = useAtomCommand(serverEnvironment.setPluginConfig, { reportFailure: false });
  const [draft, setDraft] = useState(() =>
    pluginConfigDraft(plugin.userConfigFields, plugin.userConfig),
  );
  const [cleared, setCleared] = useState<ReadonlyArray<string>>([]);
  // The settings the form started from; another client's save or an update restarts it.
  const basis = JSON.stringify([plugin.userConfigFields, plugin.userConfig]);
  const [startedFrom, setStartedFrom] = useState(basis);
  if (startedFrom !== basis) {
    setStartedFrom(basis);
    setDraft(pluginConfigDraft(plugin.userConfigFields, plugin.userConfig));
    setCleared([]);
  }
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const missing = attempted
    ? pluginConfigMissing(plugin.userConfigFields, draft, plugin.userConfig)
    : [];
  const submit = async () => {
    setAttempted(true);
    setNotice(null);
    if (pluginConfigMissing(plugin.userConfigFields, draft, plugin.userConfig).length > 0) return;
    setSaving(true);
    setError(null);
    const result = await save({
      environmentId,
      input: {
        id: plugin.id,
        userConfig: pluginConfigInput(plugin.userConfigFields, draft, cleared),
      },
    });
    setSaving(false);
    if (result._tag === "Failure") {
      setError(formatEnvironmentQueryError(result.cause, m));
      return;
    }
    // Typed secrets leave the form once stored; later saves keep them without sending them again.
    setDraft(pluginConfigDraft(result.value.userConfigFields, result.value.userConfig));
    setCleared([]);
    setAttempted(false);
    setNotice(gt`Saved.`);
  };
  return (
    <SettingsSection
      title={gt`Settings`}
      footer={gt`Sensitive values are kept in this environment's secret store.`}
    >
      <PluginConfigFields
        fields={plugin.userConfigFields}
        draft={draft}
        onChange={setDraft}
        missing={missing}
        values={plugin.userConfig}
        cleared={cleared}
        onClearedChange={setCleared}
      />
      <View className="gap-2 border-t border-border-subtle p-4">
        {error === null ? null : (
          <Text selectable accessibilityRole="alert" className="text-sm text-danger-foreground">
            {error}
          </Text>
        )}
        {notice === null ? null : (
          <Text accessibilityRole="text" className="text-sm text-foreground-muted">
            {notice}
          </Text>
        )}
        <Button
          label={gt`Save settings`}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={saving}
          onPress={() => void submit()}
        />
      </View>
    </SettingsSection>
  );
}
