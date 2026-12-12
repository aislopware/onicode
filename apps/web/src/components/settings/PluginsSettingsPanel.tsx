import type {
  EnvironmentId,
  PluginNativeEntry,
  PluginNativeProvider,
  PluginSource,
  PluginSummary,
} from "@onicode/contracts";
import {
  pluginNativeAttention,
  pluginNativeChangeNote,
  pluginSurfaceSummary,
} from "@onicode/client-runtime/plugins";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PlusIcon } from "~/icons";
import { useState } from "react";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useEnvironment } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { usePluginDialog } from "./PluginReviewDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SyncedProfileStatusBar } from "./SyncedProfileStatusBar";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Plugins: the plugins every agent on this environment gets, and the plugins the
 * providers installed themselves that Onicode could not take over.
 */
export function PluginsSettingsPanel() {
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const [runtimeEnvId, setRuntimeEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (runtimeEnvId !== null
      ? connectedEnvironments.find((candidate) => candidate.environmentId === runtimeEnvId)
      : undefined) ?? environment;
  if (activeEnvironment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="plugins" title={gt`Plugins`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <PluginsGate
      key={activeEnvironment.environmentId}
      environmentId={activeEnvironment.environmentId}
      onSelectRuntimeEnvironment={setRuntimeEnvId}
    />
  );
}

function PluginsGate({
  environmentId,
  onSelectRuntimeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly onSelectRuntimeEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const serverConfig = useEnvironment(environmentId)?.serverConfig;
  if (serverConfig !== undefined && serverConfig !== null) {
    if (serverConfig.environment.capabilities.plugins !== true) {
      return (
        <SettingsPageContainer>
          <SettingsSection id="plugins" title={gt`Plugins`}>
            <SettingsRow
              title={<T>This environment's server is older than plugins</T>}
              description={<T>Update it to install plugins here.</T>}
            />
          </SettingsSection>
        </SettingsPageContainer>
      );
    }
  }
  return (
    <PluginsSections
      environmentId={environmentId}
      onSelectRuntimeEnvironment={onSelectRuntimeEnvironment}
    />
  );
}

function PluginsSections({
  environmentId,
  onSelectRuntimeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly onSelectRuntimeEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const canManage = useAtomValue(serverEnvironment.installPlugin.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    serverEnvironment.pluginsLive({ environmentId, input: {} }),
    useMessages(),
  );
  const dialog = usePluginDialog(environmentId);
  const plugins = query.data?.plugins ?? [];
  const attention = pluginNativeAttention(query.data ?? undefined);

  return (
    <SettingsPageContainer>
      <SyncedProfileStatusBar
        selectedEnvironmentId={environmentId}
        onSelectEnvironmentId={onSelectRuntimeEnvironment}
        approvalNamespaces={["plugin"]}
        runtimeSelectorLabel={gt`Machine status:`}
      />
      <SettingsSection
        id="plugins"
        title={gt`Plugins`}
        description={
          <T>
            Skills, commands, subagents, hooks, rules and MCP servers in one package. Every agent on
            this environment gets what its provider supports.
          </T>
        }
        headerAction={
          canManage ? (
            <Button size="sm" variant="outline" onClick={dialog.add}>
              <PlusIcon aria-hidden />
              <T>Add plugin</T>
            </Button>
          ) : null
        }
      >
        {query.data === null ? (
          query.error === null ? (
            <SettingsRow
              title={<T>Loading plugins…</T>}
              role="status"
              aria-live="polite"
              aria-busy="true"
            />
          ) : (
            <SettingsRow
              title={<T>Couldn't load plugins</T>}
              description={<span role="alert">{query.error}</span>}
              control={
                <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                  <T>Try again</T>
                </Button>
              }
            />
          )
        ) : plugins.length === 0 ? (
          <SettingsRow
            title={<T>No plugins yet</T>}
            description={
              <T>
                Add one from a folder or a Git repository. Plugins you installed in Claude Code,
                Codex, Cursor or Antigravity show up here on their own.
              </T>
            }
          />
        ) : (
          plugins.map((plugin) => (
            <PluginRow
              key={plugin.id}
              environmentId={environmentId}
              plugin={plugin}
              canManage={canManage}
              onSettings={() => dialog.settings(plugin)}
              onUpdate={() => dialog.update(plugin)}
            />
          ))
        )}
      </SettingsSection>
      {canManage && query.data !== null ? (
        <NativePluginRows environmentId={environmentId} entries={attention} />
      ) : null}
      {dialog.dialog}
    </SettingsPageContainer>
  );
}

function PluginRow({
  environmentId,
  plugin,
  canManage,
  onSettings,
  onUpdate,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginSummary;
  readonly canManage: boolean;
  readonly onSettings: () => void;
  readonly onUpdate: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const setEnabled = useAtomCommand(serverEnvironment.setPluginEnabled, { reportFailure: false });
  const uninstall = useAtomCommand(serverEnvironment.uninstallPlugin, { reportFailure: false });
  const [switching, setSwitching] = useState(false);
  const [removing, setRemoving] = useState<null | "confirm" | "busy">(null);

  const toggle = async (enabled: boolean) => {
    setSwitching(true);
    const result = await setEnabled({ environmentId, input: { id: plugin.id, enabled } });
    setSwitching(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: enabled
          ? gt`Couldn't turn on ${{ name: plugin.name }}`
          : gt`Couldn't turn off ${{ name: plugin.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };

  const remove = async () => {
    setRemoving("busy");
    const result = await uninstall({ environmentId, input: { id: plugin.id } });
    if (result._tag === "Failure") {
      setRemoving("confirm");
      toastManager.add({
        type: "error",
        title: gt`Couldn't uninstall ${{ name: plugin.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    setRemoving(null);
    toastManager.add({ type: "success", title: gt`Uninstalled ${{ name: plugin.name }}` });
  };

  const parts = pluginSurfaceSummary(plugin.surfaces, m);
  const nativeNote = pluginNativeChangeNote(plugin, m);
  return (
    <>
      <SettingsRow
        title={
          <span className="inline-flex items-baseline gap-2">
            <span>{plugin.name}</span>
            {plugin.version === undefined ? null : (
              <span className="text-xs font-normal text-muted-foreground">{plugin.version}</span>
            )}
          </span>
        }
        description={plugin.description}
        status={
          <div className="grid gap-0.5">
            <span>
              {parts === "" ? (
                <PluginSourceText source={plugin.source} />
              ) : (
                <>
                  {parts} · <PluginSourceText source={plugin.source} />
                </>
              )}
            </span>
            {nativeNote === null ? null : (
              <span className="text-warning-foreground">{nativeNote}</span>
            )}
            {plugin.missingConfig.length === 0 ? null : (
              <span className="text-warning-foreground">
                <T>Needs settings before its servers start.</T>
              </span>
            )}
            {plugin.warnings.map((warning) => (
              <span key={warning} className="text-warning-foreground">
                {warning}
              </span>
            ))}
          </div>
        }
        control={
          canManage ? (
            <div className="flex items-center gap-2">
              <Switch
                checked={plugin.enabled}
                disabled={switching}
                aria-label={gt`Use ${{ name: plugin.name }}`}
                onCheckedChange={(checked) => void toggle(checked)}
              />
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={gt`More for ${{ name: plugin.name }}`}
                    />
                  }
                >
                  <EllipsisIcon aria-hidden />
                </MenuTrigger>
                <MenuPopup align="end">
                  {plugin.userConfigFields.length === 0 ? null : (
                    <MenuItem onClick={onSettings}>
                      <T>Settings…</T>
                    </MenuItem>
                  )}
                  <MenuItem onClick={onUpdate}>
                    <T>Check for update…</T>
                  </MenuItem>
                  <MenuItem variant="destructive" onClick={() => setRemoving("confirm")}>
                    <T>Uninstall…</T>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">
              {plugin.enabled ? <T>On</T> : <T>Off</T>}
            </span>
          )
        }
      />
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Uninstall ${{ name: plugin.name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {plugin.source.type === "native" && plugin.source.provider === "cursor" ? (
                <T>
                  Its files, its data and its stored settings are deleted here. Grok Build still
                  loads the copy Cursor installed.
                </T>
              ) : plugin.source.type === "native" ? (
                <T>
                  Its files, its data and its stored settings are deleted here. The copy its
                  provider installed stays off until you import it again.
                </T>
              ) : (
                <T>Its files, its data and its stored settings are deleted.</T>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={removing === "busy"}
              render={<Button variant="outline" disabled={removing === "busy"} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={removing === "busy"}
              onClick={() => void remove()}
            >
              {removing === "busy" && <Spinner size="sm" />}
              <T>Uninstall</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function PluginSourceText({ source }: { readonly source: PluginSource }) {
  switch (source.type) {
    case "local":
      return <span className="break-all">{source.path}</span>;
    case "git":
      return (
        <span className="break-all">
          {source.url}
          {source.ref === undefined ? "" : `@${source.ref}`}
          {source.subdir === undefined ? "" : ` (${source.subdir})`}
        </span>
      );
    case "native":
      return <ImportedFrom provider={source.provider} />;
  }
}

function ImportedFrom({ provider }: { readonly provider: PluginNativeProvider }) {
  const gt = useGT();
  return gt`Imported from ${{ provider: nativeProviderName(provider) }}`;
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

/** Provider installs that are not in Onicode: removed here, a name taken, or unreadable. */
function NativePluginRows({
  environmentId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PluginNativeEntry>;
}) {
  const gt = useGT();
  const m = useMessages();
  const rescan = useAtomCommand(serverEnvironment.rescanNativePlugins, { reportFailure: false });
  const [scanning, setScanning] = useState(false);
  const lookAgain = async () => {
    setScanning(true);
    const result = await rescan({ environmentId, input: {} });
    setScanning(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't look for your agents' plugins`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };
  return (
    <SettingsSection
      id="plugin-imports"
      title={gt`Installed by your agents`}
      description={
        <T>
          Onicode copies the plugins Claude Code, Codex, Cursor and Antigravity installed, and turns
          their own copies off so each agent loads a plugin once. Grok Build still loads Cursor's
          own copies. Their files stay as they are.
        </T>
      }
      headerAction={
        <Button
          size="sm"
          variant="outline"
          disabled={scanning}
          aria-busy={scanning}
          onClick={() => void lookAgain()}
        >
          {scanning && <Spinner size="sm" />}
          <T>Look again</T>
        </Button>
      }
    >
      {entries.length === 0 ? (
        <SettingsRow title={<T>Every plugin your agents installed is in Onicode</T>} />
      ) : (
        entries.map((entry) => (
          <NativePluginRow
            key={`${entry.provider}\n${entry.nativeId}`}
            environmentId={environmentId}
            entry={entry}
          />
        ))
      )}
    </SettingsSection>
  );
}

function NativePluginRow({
  environmentId,
  entry,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: PluginNativeEntry;
}) {
  const gt = useGT();
  const m = useMessages();
  const importNative = useAtomCommand(serverEnvironment.importNativePlugin, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const result = await importNative({
      environmentId,
      input: { nativeId: entry.nativeId, provider: entry.provider },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't import ${{ name: entry.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      return;
    }
    toastManager.add({ type: "success", title: gt`Imported ${{ name: entry.name }}` });
  };
  return (
    <SettingsRow
      title={entry.name}
      description={gt`From ${{ provider: nativeProviderName(entry.provider) }}`}
      status={
        entry.state === "dismissed" ? (
          entry.provider === "cursor" ? (
            <T>You uninstalled it here. Grok Build still loads its own copy.</T>
          ) : (
            <T>You uninstalled it here, so its own copy stays off.</T>
          )
        ) : entry.state === "duplicate" ? (
          entry.provider === "cursor" ? (
            <T>Another plugin with this name is installed. Grok Build still loads its own copy.</T>
          ) : (
            <T>Another plugin with this name is installed, so its own copy stays off.</T>
          )
        ) : (
          <span className="text-warning-foreground">{entry.detail ?? gt`Couldn't read it.`}</span>
        )
      }
      control={
        entry.state === "duplicate" ? null : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void run()}
          >
            {busy && <Spinner size="sm" />}
            {entry.state === "dismissed" ? <T>Import</T> : <T>Try again</T>}
          </Button>
        )
      }
    />
  );
}
