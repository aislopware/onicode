import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  isManagedSettingPath,
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EnvironmentId,
  type ManagedPolicySummary,
  type McpGatewayServer,
  type McpServerConfig,
  type McpStartupFailure,
  type ProjectId,
  type ProviderInstanceId,
  type RepositoryMcpServer,
  type ServerSettings,
  type ThreadId,
} from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  ONICODE_TOOLS_TITLE,
  alwaysAllowedCount,
} from "@onicode/client-runtime/state/shared-settings";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { scopeThreadRef } from "@onicode/client-runtime/environment";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { isAgentMcpServerOff, isOniMcpServer } from "@onicode/shared/agentTools";
import { useNavigate } from "@tanstack/react-router";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { BuildingIcon, CheckIcon, PencilIcon, PlusIcon, Trash2Icon } from "~/icons";
import { type ReactNode, useEffect, useState } from "react";

import { resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { readThreadShell } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "../../lib/utils";
import { useEnvironment, useEnvironments } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { profileSyncStatusesAtom, repoBindingsListAtom } from "../../state/profileSync";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { McpSessionSignIn } from "../chat/McpSignInAction";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ManagedControl } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, InlineButton } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { SyncedProfileStatusBar } from "./SyncedProfileStatusBar";
import { settingsScopeCheckoutLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  classifyMcpServerGroup,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  groupMcpServers,
  isAgentMcpServerInOnicode,
  mcpServerEntry,
  mcpServerNote,
  mcpSignInDismissalPatch,
  projectMcpServerConfigs,
  sortAgentMcpServers,
  type McpServerGroup,
  type McpServerNote,
  type McpServerNoteTone,
} from "@onicode/client-runtime/mcp-servers";

const TOOLS_GRID_ACTIONS =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content_max-content]";
const TOOLS_GRID_READONLY =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_max-content]";
const AGENT_GRID =
  "@min-[42rem]/tools-table:grid @min-[42rem]/tools-table:grid-cols-[13rem_minmax(0,1fr)_minmax(9rem,11.5rem)_max-content]";
const SUBGRID_ROW =
  "@min-[42rem]/tools-table:col-span-full @min-[42rem]/tools-table:grid-cols-subgrid @min-[42rem]/tools-table:gap-x-4";

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * Onicode holds for them, and the servers agents load from their own configs, ready to add. With a
 * project selected, the servers that project adds come first.
 */
export function ToolsSettingsPanel() {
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
        <SettingsSection id="mcp-servers" title={gt`MCP servers`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsSections
      key={activeEnvironment.environmentId}
      environmentId={activeEnvironment.environmentId}
      onSelectRuntimeEnvironment={setRuntimeEnvId}
    />
  );
}

export type McpStartupFailureRow = McpStartupFailure & {
  readonly instanceId: ProviderInstanceId;
  readonly provider: string;
};

export function McpStartupFailuresSection({
  environmentId,
  settings,
  failures,
  checkoutLabels,
  policy,
  managed,
  canEdit,
  canWriteSettings,
  editDisabledReason,
  onOpenThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly failures: ReadonlyArray<McpStartupFailureRow>;
  readonly checkoutLabels: ReadonlyMap<ProjectId, { label: string; workspaceRoot: string }>;
  readonly policy: ManagedPolicySummary | undefined;
  readonly managed: string | undefined;
  readonly canEdit: boolean;
  readonly canWriteSettings: boolean;
  readonly editDisabledReason: string | undefined;
  readonly onOpenThread: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const configs = settings.mcpServers;
  return (
    <SettingsSection id="mcp-failures" title={gt`Needs attention`}>
      {failures.map(({ name, instanceId, provider, signIn, canDisable, definedBy, projectId }) => {
        const checkout = projectId ? checkoutLabels.get(projectId) : undefined;
        const projectTransport = projectId
          ? settings.projectSettingsOverrides[projectId]?.mcpServers?.[name]?.transport
          : undefined;
        const config = definedBy === "settings" ? mcpServerEntry(configs, name) : undefined;
        const source = config
          ? { transport: config.transport }
          : definedBy === "project" && projectId && projectTransport
            ? {
                projectId,
                projectLabel: checkout?.workspaceRoot ?? projectId,
                transport: projectTransport,
              }
            : definedBy === "agent" && canDisable && !isOniMcpServer(settings, name)
              ? ("agent" as const)
              : null;
        const path = definedBy === "agent" ? "disabledAgentMcpServers" : `mcpServers.${name}`;
        const locked = isManagedSettingPath(policy, path) ? managed : undefined;
        return (
          <SettingsRow
            key={JSON.stringify([instanceId, name, definedBy, projectId])}
            title={
              <span className="flex min-w-0 flex-wrap items-center gap-x-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                  <span className="min-w-0 break-all">{name}</span>
                </span>
                {projectId ? (
                  <span className="min-w-0 break-all text-xs text-muted-foreground">
                    {checkout?.label ?? projectId}
                  </span>
                ) : null}
              </span>
            }
            description={
              signIn ? (
                <span className="flex flex-wrap gap-x-2">
                  {gt`${{ provider }} needs a sign-in`}
                  <InlineButton onClick={() => onOpenThread(signIn.threadId)}>
                    {gt`Open thread`}
                  </InlineButton>
                </span>
              ) : (
                gt`Failed to start in ${{ provider }}`
              )
            }
            control={
              <div className="flex items-center gap-3">
                <McpSessionSignIn environmentId={environmentId} server={name} target={signIn} />
                {source ? (
                  <EditControl
                    lockedReason={locked}
                    disabledReason={
                      definedBy === "project" && canWriteSettings ? undefined : editDisabledReason
                    }
                  >
                    <RemoveMcpServer
                      environmentId={environmentId}
                      name={name}
                      source={source}
                      disabled={
                        locked !== undefined ||
                        (definedBy === "project" ? !canWriteSettings : !canEdit)
                      }
                    />
                  </EditControl>
                ) : null}
              </div>
            }
          />
        );
      })}
    </SettingsSection>
  );
}

function ToolsSections({
  environmentId,
  onSelectRuntimeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly onSelectRuntimeEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { scope, groups } = useSettingsScope();
  const navigate = useNavigate();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const updateDismissals = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [restoringDismissals, setRestoringDismissals] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const hasServerConfig = useEnvironment(environmentId)?.serverConfig != null;
  // Reading the file needs the same permission, and a connected server config.
  const showsRepositoryServers = canManage && hasServerConfig;
  const projectScoped = scope.kind === "project" || scope.kind === "checkout";
  const failures =
    useAtomValue(mcpFailuresByEnvironmentAtom)
      .find((entry) => entry.environmentId === environmentId)
      ?.failures.filter(
        ({ projectId }) =>
          !projectScoped ||
          projectId === null ||
          scope.members.some(
            (member) => member.environmentId === environmentId && member.id === projectId,
          ),
      ) ?? [];
  const rememberedApprovals =
    settings?.codexMcpToolApprovals.filter(
      ({ projectId }) =>
        !projectScoped ||
        scope.members.some(
          (member) => member.environmentId === environmentId && member.id === projectId,
        ),
    ) ?? [];
  const checkoutLabels = new Map<ProjectId, { label: string; workspaceRoot: string }>();
  if (failures.length || rememberedApprovals.length) {
    for (const group of groups) {
      const local = group.memberProjects.filter((member) => member.environmentId === environmentId);
      for (const { id, workspaceRoot } of local) {
        checkoutLabels.set(id, {
          label: local.length > 1 ? workspaceRoot : group.displayName,
          workspaceRoot,
        });
      }
    }
  }
  const configs = settings?.mcpServers ?? {};
  const names = new Set(Object.keys(configs));
  const dismissedSignIns = Array.from(new Set(settings?.dismissedMcpSignIns ?? [])).toSorted(
    (left, right) => left.localeCompare(right),
  );
  const dismissedSignInSet = new Set(dismissedSignIns);
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  const servers = useMcpServerDialog({
    environmentId,
    names,
    onAdded: (name, config) => {
      if (config.transport.type === "http") setSignInNext(name);
    },
  });
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  // The selected project on this environment: one entry, or one per checkout it has here.
  const projects = projectScoped
    ? scope.members.filter((member) => member.environmentId === environmentId)
    : [];
  const canChange = canManage && canWriteSettings && settings !== null;
  // The environment's servers are environment-wide, like the other settings a project can't change.
  const canEdit = canChange && !projectScoped;
  const writeDisabledReason =
    canManage && !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? gt`These servers apply to the whole environment. Select All projects to change them.`
      : undefined);
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const dismissedSignInsLockedReason = isManagedSettingPath(policy, "dismissedMcpSignIns")
    ? managed
    : undefined;
  const disabledAgentMcpServersLockedReason = isManagedSettingPath(
    policy,
    "disabledAgentMcpServers",
  )
    ? managed
    : undefined;
  const canRestoreDismissedSignIns =
    canWriteSettings &&
    settings !== null &&
    !projectScoped &&
    dismissedSignInsLockedReason === undefined;
  const restoreDisabledReason = !canWriteSettings
    ? gt`This connection lacks permission to change settings on the selected environment.`
    : projectScoped
      ? gt`MCP servers apply to the whole environment. Select All projects to change them.`
      : undefined;
  const restoreSignInPrompt = async (server: string) => {
    if (restoringDismissals.has(server)) return;
    setRestoringDismissals((current) => new Set([...current, server]));
    const result = await updateDismissals({
      environmentId,
      input: {
        patch: mcpSignInDismissalPatch({ server, dismissed: false }),
      },
    }).finally(() =>
      setRestoringDismissals((current) => {
        const next = new Set(current);
        next.delete(server);
        return next;
      }),
    );
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't restore sign-in prompt for ${{ server }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
    }
  };
  const checkouts =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : [];

  return (
    <SettingsPageContainer>
      <SyncedProfileStatusBar
        selectedEnvironmentId={environmentId}
        onSelectEnvironmentId={onSelectRuntimeEnvironment}
        approvalNamespaces={["mcp", "repo-exec"]}
        showCredentialsSynced
        runtimeSelectorLabel={gt`Server status:`}
      />
      {canManage && settings && failures.length > 0 ? (
        <McpStartupFailuresSection
          environmentId={environmentId}
          settings={settings}
          failures={failures}
          checkoutLabels={checkoutLabels}
          policy={policy}
          managed={managed}
          canEdit={canEdit}
          canWriteSettings={canWriteSettings}
          editDisabledReason={editDisabledReason}
          onOpenThread={(threadId) => {
            const ref = scopeThreadRef(environmentId, threadId);
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(
                resolveThreadOpenRoute(ref, readThreadShell(ref), false),
              ),
            });
          }}
        />
      ) : null}
      {projects.map((project) => {
        const own = projectMcpServerConfigs(settings, project.id);
        if (settings === null || Object.keys(own).length === 0) return null;
        return (
          <McpServerRows
            key={project.id}
            environmentId={environmentId}
            project={project}
            configs={own}
            dismissedSignIns={dismissedSignInSet}
            canManage={canManage}
            canEdit={canChange}
            canRestoreDismissedSignIns={canRestoreDismissedSignIns}
            restoringDismissals={restoringDismissals}
            editDisabledReason={writeDisabledReason}
            lockedReason={lockedReason}
            onRestoreSignInPrompt={restoreSignInPrompt}
            sectionId={`project-mcp-servers-${project.id}`}
            title={gt`This project's servers`}
            description={
              <>
                <T>Only agents working in this project get these.</T>
                {projects.length > 1 ? (
                  <span className="block truncate font-mono text-xs">{project.workspaceRoot}</span>
                ) : null}
              </>
            }
          />
        );
      })}
      <McpServerRows
        environmentId={environmentId}
        configs={configs}
        dismissedSignIns={dismissedSignInSet}
        canManage={canManage}
        canEdit={canEdit}
        canRestoreDismissedSignIns={canRestoreDismissedSignIns}
        restoringDismissals={restoringDismissals}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        onEdit={servers.edit}
        onRestoreSignInPrompt={restoreSignInPrompt}
        signInNext={signInNext}
        onSignInNextHandled={() => setSignInNext(null)}
        sectionId="mcp-servers"
        title={gt`MCP servers`}
        headerAction={
          canManage ? (
            <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
              <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
                <PlusIcon aria-hidden />
                <T>Add server</T>
              </Button>
            </EditControl>
          ) : null
        }
      />
      {dismissedSignIns.length > 0 ? (
        <SettingsSection
          id="dismissed-mcp-sign-ins"
          title={gt`Dismissed sign-in prompts`}
          description={
            <T>
              New threads won't ask to sign in to these MCP servers until you sign in or turn
              prompts back on.
            </T>
          }
        >
          {dismissedSignIns.map((server) => {
            const busy = restoringDismissals.has(server);
            return (
              <SettingsRow
                key={server}
                title={server}
                control={
                  <EditControl
                    lockedReason={dismissedSignInsLockedReason}
                    disabledReason={restoreDisabledReason}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!canRestoreDismissedSignIns || busy}
                      aria-busy={busy}
                      aria-label={gt`Show sign-in prompt again for ${{ server }}`}
                      onClick={() => void restoreSignInPrompt(server)}
                    >
                      {busy ? <Spinner size="sm" /> : null}
                      <T>Show again</T>
                    </Button>
                  </EditControl>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {showsRepositoryServers
        ? checkouts.map((member, index) => (
            <RepositoryMcpServerRows
              key={member.id}
              environmentId={environmentId}
              projectId={member.id}
              projectName={
                checkouts.length > 1 ? settingsScopeCheckoutLabel(member, checkouts) : undefined
              }
              anchor={index === 0}
            />
          ))
        : null}
      {canManage ? (
        <AgentMcpServerRows
          environmentId={environmentId}
          configs={configs}
          serversOff={settings?.disabledAgentMcpServers ?? []}
          projectOverrides={settings?.projectSettingsOverrides ?? {}}
          canSwitch={
            canWriteSettings &&
            settings !== null &&
            !projectScoped &&
            disabledAgentMcpServersLockedReason === undefined
          }
          switchLockedReason={disabledAgentMcpServersLockedReason}
          canAdd={canEdit}
          addLockedReason={addLockedReason}
          editDisabledReason={editDisabledReason}
          onImport={servers.importServer}
        />
      ) : null}
      {rememberedApprovals.length > 0 ? (
        <FoldedSettingsSection
          id="remembered-tool-approvals"
          title={m(ONICODE_TOOLS_TITLE)}
          summary={m(alwaysAllowedCount(rememberedApprovals.length))}
        >
          {rememberedApprovals.map((approval) => {
            const checkout = checkoutLabels.get(approval.projectId)?.label ?? approval.projectId;
            const provider =
              settings?.providerInstances[approval.instanceId]?.displayName ??
              (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
            const detail = [checkout, provider].join(" · ");
            return (
              <SettingsRow
                key={codexMcpToolApprovalKey(approval)}
                title={approval.tool}
                description={detail}
                control={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!canWriteSettings}
                    aria-label={`${gt`Revoke approval for ${{ tool: approval.tool }}`} · ${detail}`}
                    onClick={() =>
                      void updateSettings({
                        environmentId,
                        input: { patch: { revokeCodexMcpToolApprovals: [approval] } },
                      })
                    }
                  >
                    <T>Revoke</T>
                  </Button>
                }
              />
            );
          })}
          <div className="flex justify-end px-3 py-2 sm:px-4">
            <Button
              variant="ghost"
              size="sm"
              disabled={!canWriteSettings}
              onClick={() =>
                void updateSettings({
                  environmentId,
                  input: { patch: { revokeCodexMcpToolApprovals: rememberedApprovals } },
                })
              }
            >
              <T>Reset all</T>
            </Button>
          </div>
        </FoldedSettingsSection>
      ) : null}
      {servers.dialog}
    </SettingsPageContainer>
  );
}

function McpServerRows({
  environmentId,
  project,
  configs,
  dismissedSignIns,
  canManage,
  canEdit,
  canRestoreDismissedSignIns,
  restoringDismissals,
  editDisabledReason,
  lockedReason,
  onEdit,
  onRestoreSignInPrompt,
  signInNext = null,
  onSignInNextHandled,
  sectionId,
  title,
  description,
  headerAction,
}: {
  readonly environmentId: EnvironmentId;
  /** Set for one project's own servers; the environment's otherwise. */
  readonly project?: { id: ProjectId; workspaceRoot: string };
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly dismissedSignIns: ReadonlySet<string>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly canRestoreDismissedSignIns: boolean;
  readonly restoringDismissals: ReadonlySet<string>;
  readonly editDisabledReason: string | undefined;
  /** Why an administrator's policy keeps this server as it is, if it does. */
  readonly lockedReason: (name: string) => string | undefined;
  /** Absent where servers can't be edited, as for a project's own. */
  readonly onEdit?: (name: string, config: McpServerConfig) => void;
  readonly onRestoreSignInPrompt: (server: string) => Promise<void>;
  readonly signInNext?: string | null;
  readonly onSignInNextHandled?: () => void;
  readonly sectionId: string;
  readonly title: string;
  readonly description?: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  const projectId = project?.id;
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
    useMessages(),
  );
  if (projectId !== undefined && query.data !== null) {
    // An older server ignores the project and lists the environment's servers, shown below anyway.
    if (query.data.projectId !== projectId || query.data.servers.length === 0) return null;
  }
  const section = (rows: ReactNode) => (
    <SettingsSection
      id={sectionId}
      title={title}
      description={description}
      headerAction={headerAction}
    >
      {rows}
    </SettingsSection>
  );
  const notice =
    editDisabledReason === undefined ? null : (
      <p className="px-4 py-2 text-xs text-muted-foreground first:rounded-t-xl">
        {editDisabledReason}
      </p>
    );
  if (query.data === null) {
    return section(
      <>
        {notice}
        {query.error === null ? (
          <SettingsRow
            title={
              <span className="inline-flex items-center gap-2">
                <Spinner size="sm" tone="muted" />
                <T>Checking your MCP servers…</T>
              </span>
            }
            role="status"
            aria-live="polite"
            aria-busy="true"
          />
        ) : (
          <SettingsRow
            title={<T>Couldn't check your MCP servers</T>}
            description={<span role="alert">{query.error}</span>}
            control={
              <Button variant="outline" size="sm" onClick={() => query.refresh()}>
                <T>Try again</T>
              </Button>
            }
          />
        )}
      </>,
    );
  }
  if (query.data.servers.length === 0) {
    return section(
      <>
        {notice}
        <SettingsRow
          title={<T>No MCP servers</T>}
          description={
            canManage ? (
              <T>Add one here, or from the servers your agents use below.</T>
            ) : (
              <T>No MCP servers configured on this environment.</T>
            )
          }
        />
      </>,
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  const gridCols = canManage ? TOOLS_GRID_ACTIONS : TOOLS_GRID_READONLY;
  const hasTopBanner = editDisabledReason !== undefined;

  return section(
    <>
      {notice}
      <div className="@container/tools-table">
        <div className={gridCols}>
          <div
            aria-hidden
            className={cn(
              "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
              !hasTopBanner && "rounded-t-xl",
              SUBGRID_ROW,
            )}
          >
            <span>
              <T context="table column heading for MCP server name">Server</T>
            </span>
            <span>
              <T context="table column heading for MCP server URL or command">Address or command</T>
            </span>
            <span />
            {canManage ? <span /> : null}
          </div>
          {groups.flatMap(({ group, servers }, groupIndex) => [
            ...(showGroupHeaders
              ? [
                  <h3
                    key={`group:${group}`}
                    className={cn(
                      "px-4 pt-2.5 pb-1 text-xs font-medium text-muted-foreground @min-[42rem]/tools-table:col-span-full",
                      groupIndex > 0 && "border-t border-border/50",
                    )}
                  >
                    <ServerGroupLabel group={group} />
                  </h3>,
                ]
              : []),
            ...servers.map((server, rowIndex) => (
              <McpGatewayServerRow
                key={`server:${server.name}`}
                environmentId={environmentId}
                project={project}
                server={server}
                config={mcpServerEntry(configs, server.name)}
                signInPromptDismissed={dismissedSignIns.has(server.name)}
                canRestoreDismissedSignIns={canRestoreDismissedSignIns}
                restoringSignInPrompt={restoringDismissals.has(server.name)}
                canManage={canManage}
                canEdit={canEdit}
                isRefreshing={query.isPending}
                divided={rowIndex > 0 || (!showGroupHeaders && groupIndex > 0)}
                topRoundedOnNarrow={
                  !hasTopBanner && !showGroupHeaders && groupIndex === 0 && rowIndex === 0
                }
                lockedReason={lockedReason(server.name)}
                editDisabledReason={editDisabledReason}
                onEdit={onEdit}
                onRestoreSignInPrompt={onRestoreSignInPrompt}
                signInNext={signInNext === server.name}
                onSignInNextHandled={onSignInNextHandled}
                onRecheck={() => query.refresh()}
              />
            )),
          ])}
        </div>
      </div>
    </>,
  );
}

function ServerGroupLabel({ group }: { readonly group: McpServerGroup }) {
  switch (group) {
    case "signed-in":
      return <T context="MCP server group heading">Signed in</T>;
    case "needs-sign-in":
      return <T context="MCP server group heading">Needs sign-in</T>;
    case "other":
      return <T context="MCP server group heading">Other servers</T>;
  }
}

function RemoveMcpServer({
  environmentId,
  name,
  source,
  disabled,
  compact,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly source:
    | "agent"
    | {
        readonly transport: McpServerConfig["transport"];
        readonly projectId?: ProjectId;
        readonly projectLabel?: string;
      };
  readonly disabled: boolean;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const removeServer = async () => {
    if (source === "agent") {
      return save({
        environmentId,
        input: { patch: { setAgentMcpServerOff: { name, off: true } } },
      });
    }
    if (source.transport.type === "http") {
      const result = await signOut({
        environmentId,
        input: { server: name, removingFrom: source.projectId ?? null },
      });
      if (result._tag === "Failure") return result;
    }
    const patch = source.projectId
      ? { removeProjectMcpServer: { projectId: source.projectId, name } }
      : { mcpServers: { [name]: null } };
    return save({ environmentId, input: { patch } });
  };
  const remove = async () => {
    setRemoving("busy");
    const result = await removeServer();
    setRemoving(null);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: name }}` },
    );
  };

  return (
    <>
      <Button
        variant={compact ? "ghost" : "outline"}
        size={compact ? "icon-sm" : "sm"}
        disabled={disabled}
        aria-label={gt`Remove ${{ server: name }} from Onicode`}
        onClick={() => setRemoving("confirm")}
      >
        <Trash2Icon aria-hidden />
        {compact ? null : <T>Remove</T>}
      </Button>
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {source !== "agent" && source.projectLabel ? (
                <span className="block break-all">{source.projectLabel}</span>
              ) : null}
              {source === "agent" ? (
                <T>
                  Agents in Onicode will stop loading this server. The original config stays in
                  place. You can turn it back on under Found in your agents.
                </T>
              ) : source.transport.type === "http" ? (
                <T>Onicode signs out unless another configuration uses this sign-in.</T>
              ) : (
                <T>Agents stop getting it from Onicode.</T>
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
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function McpGatewayServerRow({
  environmentId,
  project,
  server,
  config,
  signInPromptDismissed,
  canRestoreDismissedSignIns,
  restoringSignInPrompt,
  canManage,
  canEdit,
  isRefreshing,
  divided,
  topRoundedOnNarrow,
  lockedReason,
  editDisabledReason,
  onEdit,
  onRestoreSignInPrompt,
  signInNext,
  onSignInNextHandled,
  onRecheck,
}: {
  readonly environmentId: EnvironmentId;
  /** The project whose own server this is; one of the environment's otherwise. */
  readonly project: { id: ProjectId; workspaceRoot: string } | undefined;
  readonly server: McpGatewayServer;
  readonly config: McpServerConfig | undefined;
  readonly signInPromptDismissed: boolean;
  readonly canRestoreDismissedSignIns: boolean;
  readonly restoringSignInPrompt: boolean;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly isRefreshing: boolean;
  readonly divided: boolean;
  readonly topRoundedOnNarrow: boolean;
  /** Its settings are locked: no Edit or Remove, since Remove signs out before saving. */
  readonly lockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  readonly onRestoreSignInPrompt: (server: string) => Promise<void>;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: (() => void) | undefined;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [signingOut, setSigningOut] = useState(false);
  const projectId = project?.id;
  const input = { server: server.name, ...(projectId === undefined ? {} : { projectId }) };
  const { begin, dialog } = useMcpSignInDialog({
    server: server.name,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause, m) }
        : { ok: true, value: result.value };
    },
  });
  const leave = async () => {
    setSigningOut(true);
    const result = await signOut({ environmentId, input });
    setSigningOut(false);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't sign out of ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Signed out of ${{ server: server.name }}` },
    );
  };
  const group = classifyMcpServerGroup(server);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled?.();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

  const note = mcpServerNote(server, config, { signInPromptDismissed });
  const noteBadge =
    note === null ? null : <McpServerNoteBadge note={note} project={projectId !== undefined} />;
  const turnedOff = server.unavailable === "turned-off";

  const signInControl =
    server.signIn === "signed-in" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={signingOut}
        aria-busy={signingOut}
        aria-label={gt`Sign out of ${{ server: server.name }}`}
        onClick={() => void leave()}
      >
        {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
      </Button>
    ) : group === "needs-sign-in" ? (
      <Button
        variant={offersSignIn ? "default" : "outline"}
        size="sm"
        disabled={!offersSignIn}
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : note?.kind === "unreachable" ? (
      <Button
        variant="outline"
        size="sm"
        disabled={isRefreshing}
        aria-busy={isRefreshing}
        aria-label={gt`Check ${{ server: server.name }} again`}
        onClick={onRecheck}
      >
        {isRefreshing ? <T>Checking…</T> : <T>Check again</T>}
      </Button>
    ) : null;

  const actions = !canManage ? null : (
    <div className="flex items-center justify-end gap-1.5">
      {signInControl}
      {config === undefined ? (
        <span aria-hidden className="inline-block size-8 shrink-0 sm:size-7" />
      ) : (
        <>
          {signInPromptDismissed && canRestoreDismissedSignIns ? (
            <Button
              variant="outline"
              size="sm"
              disabled={restoringSignInPrompt}
              aria-busy={restoringSignInPrompt}
              aria-label={gt`Show sign-in prompt again for ${{ server: server.name }}`}
              onClick={() => void onRestoreSignInPrompt(server.name)}
            >
              {restoringSignInPrompt ? <Spinner size="sm" /> : null}
              <T>Show again</T>
            </Button>
          ) : null}
          <EditControl lockedReason={lockedReason} disabledReason={editDisabledReason}>
            {onEdit && config.enabled === false && (
              <Button
                size="sm"
                variant="outline"
                disabled={!canEdit}
                aria-label={gt`Turn ${{ server: server.name }} back on for agents in Onicode`}
                onClick={() =>
                  void save({
                    environmentId,
                    input: {
                      patch: { mcpServers: { [server.name]: { ...config, enabled: true } } },
                    },
                  })
                }
              >
                <T context="lets agents load an MCP server again">Turn on</T>
              </Button>
            )}
            {onEdit && (
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={!canEdit}
                aria-label={gt`Edit ${{ server: server.name }}`}
                onClick={() => onEdit(server.name, config)}
              >
                <PencilIcon aria-hidden />
              </Button>
            )}
            <RemoveMcpServer
              environmentId={environmentId}
              name={server.name}
              source={{
                transport: config.transport,
                ...(project === undefined
                  ? {}
                  : { projectId: project.id, projectLabel: project.workspaceRoot }),
              }}
              disabled={!canEdit || lockedReason !== undefined}
              compact
            />
          </EditControl>
        </>
      )}
    </div>
  );

  return (
    <>
      <div
        className={cn(
          "grid min-h-10.5 items-center gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
          canManage ? "grid-cols-[minmax(0,1fr)_auto] gap-x-3" : "grid-cols-1",
          SUBGRID_ROW,
          divided && "border-t border-border/50",
          topRoundedOnNarrow && "@max-[42rem]/tools-table:rounded-t-xl",
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <McpServerTitle
            name={server.name}
            icon={server.icon}
            command={config?.transport.type === "stdio" || server.unavailable === "runs-locally"}
            dimmed={turnedOff}
          />
          {lockedReason === undefined ? null : (
            <SharedTooltipTrigger
              render={
                <span
                  tabIndex={0}
                  role="img"
                  aria-label={lockedReason}
                  className="inline-flex shrink-0 cursor-default items-center rounded-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                />
              }
              label={lockedReason}
            >
              <BuildingIcon aria-hidden className="size-3.5" />
            </SharedTooltipTrigger>
          )}
          {noteBadge === null ? null : (
            <span className="inline-flex shrink-0 @min-[42rem]/tools-table:hidden">
              {noteBadge}
            </span>
          )}
        </div>

        <div
          className={cn(
            "col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1",
            note === null && "@min-[42rem]/tools-table:col-span-2",
          )}
        >
          <ServerAddressText summary={server.summary} />
        </div>

        {noteBadge === null ? null : (
          <div className="hidden min-w-0 @min-[42rem]/tools-table:block">{noteBadge}</div>
        )}

        {canManage ? (
          <div className="col-start-2 row-span-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
            {actions}
          </div>
        ) : null}
      </div>
      {dialog}
    </>
  );
}

const NOTE_DOT_CLASSNAME: Readonly<Record<McpServerNoteTone, string>> = {
  ready: "bg-muted-foreground/45",
  muted: "bg-muted-foreground/30",
  warning: "bg-warning",
  error: "bg-destructive",
};

function McpServerNoteBadge({
  note,
  project,
}: {
  readonly note: McpServerNote;
  /** One of a project's own servers, which only that project's agents get. */
  readonly project: boolean;
}) {
  const gt = useGT();
  const { label, detail } = mcpServerNoteCopy(note, project, gt);
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={detail}
    >
      <span
        aria-hidden
        className={cn("size-2 shrink-0 rounded-full", NOTE_DOT_CLASSNAME[note.tone])}
      />
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}

function mcpServerNoteCopy(
  note: McpServerNote,
  project: boolean,
  gt: ReturnType<typeof useGT>,
): {
  readonly label: string;
  readonly detail: string;
} {
  switch (note.kind) {
    case "signed-in-turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings. Onicode still holds its sign-in.`,
      };
    case "signed-in-local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine. Onicode still holds its sign-in.`,
      };
    case "signed-in-insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; Onicode won't send it a sign-in. Onicode still holds its sign-in.`,
      };
    case "labs-off-signed-in":
      return {
        label: gt({
          context: "MCP server requires updating Onicode on that machine",
        })`Update needed`,
        detail: gt`Signed in. Update Onicode on that machine for agents to use it.`,
      };
    case "labs-off-signed-out":
      return {
        label: gt({
          context: "MCP server requires updating Onicode on that machine",
        })`Update needed`,
        detail: gt`Update Onicode on that machine to sign in here.`,
      };
    case "sign-in-dismissed":
      return {
        label: gt({ context: "MCP server sign-in prompts are turned off" })`Prompts off`,
        detail: gt`Sign-in prompts are turned off for new threads on this environment.`,
      };
    case "code-mode":
      return {
        label: gt({ context: "MCP server used through code mode" })`Code mode`,
        detail: gt`Used through code mode: scripts call it through Onicode.`,
      };
    case "unreachable":
      return {
        label: gt({ context: "MCP server did not answer" })`Unreachable`,
        detail: gt`Couldn't reach it to check for a sign-in.`,
      };
    case "headers":
      return {
        label: gt({ context: "MCP server authenticates via custom HTTP headers" })`Uses headers`,
        detail: project
          ? gt`Uses the headers set here. Every agent in this project gets it.`
          : gt`Uses the headers set here. Every agent gets it.`,
      };
    case "no-sign-in":
      return {
        label: gt({ context: "MCP server needs no OAuth sign-in" })`No sign-in`,
        detail: project
          ? gt`Needs no sign-in. Every agent in this project gets it.`
          : gt`Needs no sign-in. Every agent gets it.`,
      };
    case "local":
      return {
        label: gt({ context: "MCP server runs locally as a command" })`Local`,
        detail: gt`Runs on this machine; Onicode starts it for scripts.`,
      };
    case "insecure":
      return {
        label: gt({ context: "MCP server uses unencrypted HTTP" })`Plain HTTP`,
        detail: gt`Plain HTTP to another machine; Onicode won't send it a sign-in.`,
      };
    case "turned-off":
      return {
        label: gt({ context: "MCP server status" })`Turned off`,
        detail: gt`Turned off in settings.`,
      };
  }
}

function ServerAddressText({ summary }: { readonly summary: string }) {
  return (
    <SharedTooltipTrigger
      render={<span className="block truncate font-mono text-xs leading-5 text-muted-foreground" />}
      label={summary}
      align="start"
      variant="code"
    >
      {summary}
    </SharedTooltipTrigger>
  );
}

/** Wraps an unavailable edit control so hover and keyboard focus still explain why it is off. */
function EditControl({
  lockedReason,
  disabledReason,
  children,
}: {
  readonly lockedReason: string | undefined;
  readonly disabledReason: string | undefined;
  readonly children: ReactNode;
}) {
  if (lockedReason !== undefined) {
    return <ManagedControl reason={lockedReason}>{children}</ManagedControl>;
  }
  if (disabledReason === undefined) return children;
  return (
    <SharedTooltipTrigger
      render={
        <span
          tabIndex={0}
          role="group"
          aria-disabled="true"
          aria-label={disabledReason}
          className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={disabledReason}
    >
      <span inert className="inline-flex">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

function AgentMcpServerRows({
  environmentId,
  configs,
  serversOff,
  projectOverrides,
  canSwitch,
  switchLockedReason,
  canAdd,
  addLockedReason,
  editDisabledReason,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  /** The agents' own servers Onicode's agent sessions skip, by name. */
  readonly serversOff: ReadonlyArray<string>;
  readonly projectOverrides: ServerSettings["projectSettingsOverrides"];
  readonly canSwitch: boolean;
  readonly switchLockedReason: string | undefined;
  readonly canAdd: boolean;
  readonly addLockedReason: string | undefined;
  readonly editDisabledReason: string | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const isOff = (name: string) =>
    isAgentMcpServerOff(
      {
        disabledAgentMcpServers: serversOff,
        mcpServers: configs,
        projectSettingsOverrides: projectOverrides,
      },
      name,
    );
  // The dimmed row and "Turn on" carry the off state; status text would widen the action column.
  const turnedOff = (name: string) => (
    <EditControl lockedReason={switchLockedReason} disabledReason={editDisabledReason}>
      <Button
        size="sm"
        variant="outline"
        aria-label={gt`Turn ${{ server: name }} back on for agents in Onicode`}
        disabled={!canSwitch}
        onClick={() => {
          void updateSettings({
            environmentId,
            input: { patch: { setAgentMcpServerOff: { name, off: false } } },
          });
        }}
      >
        <T context="lets agents load an MCP server again">Turn on</T>
      </Button>
    </EditControl>
  );
  const section = (children: ReactNode, filter?: ReactNode) => (
    <SettingsSection
      id="agent-mcp-servers"
      title={gt`Found in your agents`}
      description={
        <T>
          Servers your agents' own configs name. Onicode copies them in when it finds them and turns
          them off in sessions, so every agent reaches them through Onicode with one sign-in. The
          agent's own config stays as it is.
        </T>
      }
      headerAction={filter}
    >
      {children}
    </SettingsSection>
  );
  if (query.data === null) {
    return section(
      query.error === null ? (
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-2">
              <Spinner size="sm" tone="muted" />
              <T>Reading your agents' configs…</T>
            </span>
          }
          role="status"
          aria-live="polite"
          aria-busy="true"
        />
      ) : (
        <SettingsRow
          title={<T>Couldn't read your agents' configs</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      ),
    );
  }
  const names = new Set(Object.keys(configs));
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      query.data.servers
        .flatMap((server) => server.sources)
        .map((source) => [source.driver, source]),
    ).values(),
  ];
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : "all";
  const servers = sortAgentMcpServers(
    query.data.servers.filter(
      (server) => shown === "all" || server.sources.some((source) => source.driver === shown),
    ),
    configs,
  );
  // A disabled server may come from a file Onicode doesn't read, such as a plugin's.
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted =
    shown === "all"
      ? [...new Set(serversOff)].filter((name) => isOff(name) && !found.has(name))
      : [];
  if (servers.length === 0 && unlisted.length === 0) {
    return section(
      <SettingsRow
        title={<T>No MCP servers found</T>}
        description={
          <T>None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.</T>
        }
      />,
    );
  }
  const filter =
    agents.length < 2 ? undefined : (
      <Select
        value={shown}
        onValueChange={(value) => {
          if (value !== null) setAgentFilter(value);
        }}
      >
        <SelectTrigger aria-label={gt`Show servers from`} className="min-w-40" size="sm">
          <SelectValue>
            {shown === "all" ? (
              <T>All agents</T>
            ) : (
              <AgentOption source={agents.find((source) => source.driver === shown)} />
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value="all">
            <T>All agents</T>
          </SelectItem>
          {agents.map((source) => (
            <SelectItem key={source.driver} value={source.driver}>
              <AgentOption source={source} />
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    );

  return section(
    <div className="@container/tools-table">
      <div className={AGENT_GRID}>
        <div
          aria-hidden
          className={cn(
            "hidden border-b border-border/50 px-4 py-2 text-xs font-normal text-muted-foreground/75 first:rounded-t-xl @min-[42rem]/tools-table:grid @min-[42rem]/tools-table:items-center",
            SUBGRID_ROW,
          )}
        >
          <span>
            <T context="table column heading for MCP server name">Server</T>
          </span>
          <span>
            <T context="table column heading for MCP server URL or command">Address or command</T>
          </span>
          <span>
            <T context="table column heading for which agents configure an MCP server">From</T>
          </span>
          <span />
        </div>
        {servers.map((server, index) => {
          const added = isAgentMcpServerInOnicode(server, configs);
          const unsupported = server.transport === undefined;
          const off = isOff(server.name);
          const quiet = added || unsupported || off;
          const compactSources = formatAgentSourcesCompact(server.sources);
          const detailSources = formatAgentSourcesDetail(server.sources);
          const summary =
            server.transport === undefined
              ? undefined
              : mcpServerTransportSummary(server.transport);
          return (
            <div
              key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
              className={cn(
                "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-4 py-2 transition-colors last:rounded-b-xl hover:bg-muted/25 @min-[42rem]/tools-table:py-1.5",
                SUBGRID_ROW,
                index > 0 ? "border-t border-border/50" : "@max-[42rem]/tools-table:rounded-t-xl",
              )}
            >
              <div className="min-w-0">
                <McpServerTitle
                  name={server.name}
                  icon={server.icon}
                  command={server.transport?.type === "stdio"}
                  dimmed={quiet}
                />
              </div>

              <div className="col-start-1 row-start-2 min-w-0 @min-[42rem]/tools-table:col-start-2 @min-[42rem]/tools-table:row-start-1">
                {summary !== undefined ? (
                  <ServerAddressText summary={summary} />
                ) : server.unsupported === "sse" ? (
                  <span className="block truncate text-xs leading-5 text-muted-foreground">
                    <T>SSE transport</T>
                  </span>
                ) : null}
              </div>

              <div className="col-start-1 row-start-3 min-w-0 @min-[42rem]/tools-table:col-start-3 @min-[42rem]/tools-table:row-start-1">
                <SharedTooltipTrigger
                  render={
                    <span
                      tabIndex={0}
                      className="inline-flex max-w-full cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    />
                  }
                  label={detailSources}
                  className="whitespace-pre-line"
                >
                  <AgentIcons sources={server.sources} dimmed={quiet} />
                  <span className="truncate">{compactSources}</span>
                </SharedTooltipTrigger>
              </div>

              <div className="col-start-2 row-span-3 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4 @min-[42rem]/tools-table:row-span-1">
                {off ? (
                  turnedOff(server.name)
                ) : added ? (
                  <SharedTooltipTrigger
                    render={
                      <span className="inline-flex cursor-default items-center gap-1 text-xs leading-5 text-muted-foreground" />
                    }
                    label={gt`Already in Onicode.`}
                  >
                    <CheckIcon aria-hidden className="size-3.5 shrink-0" />
                    <T context="agent MCP server already added to Onicode">Added</T>
                  </SharedTooltipTrigger>
                ) : unsupported ? (
                  <SharedTooltipTrigger
                    render={
                      <span
                        tabIndex={0}
                        className="inline-flex cursor-default items-center gap-1.5 rounded-xs text-xs leading-5 text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      />
                    }
                    label={gt`Uses SSE, which Onicode doesn't support.`}
                  >
                    <span aria-hidden className="size-2 shrink-0 rounded-full bg-warning" />
                    <T context="agent MCP server uses unsupported transport">Unsupported</T>
                  </SharedTooltipTrigger>
                ) : (
                  <EditControl lockedReason={addLockedReason} disabledReason={editDisabledReason}>
                    <Button
                      size="sm"
                      variant="outline"
                      aria-label={gt`Add ${{ server: server.name }} to Onicode`}
                      disabled={!canAdd}
                      onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
                    >
                      <T context="verb, adds an agent's MCP server to Onicode">Add</T>
                    </Button>
                  </EditControl>
                )}
              </div>
            </div>
          );
        })}
        {unlisted.map((name, index) => (
          <div
            key={`off:${name}`}
            className={cn(
              "grid min-h-10.5 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 last:rounded-b-xl @min-[42rem]/tools-table:py-1.5",
              SUBGRID_ROW,
              servers.length + index > 0
                ? "border-t border-border/50"
                : "@max-[42rem]/tools-table:rounded-t-xl",
            )}
          >
            <div className="min-w-0">
              <McpServerTitle name={name} icon={undefined} command={false} dimmed />
            </div>
            <div className="col-start-2 row-start-1 flex items-center justify-end @min-[42rem]/tools-table:col-start-4">
              {turnedOff(name)}
            </div>
          </div>
        ))}
      </div>
    </div>,
    filter,
  );
}

const repositoryMcpTrustPermissionsAtom = environmentAtomList(
  "web-repo-mcp-trust-permissions",
  serverEnvironment.trustRepositoryMcpServer.permissionAtom,
);

/**
 * The servers a project's `.mcp.json` names. Onicode starts none of them until the user trusts it,
 * and keeps running the trusted copy when the file changes until the user reviews the change.
 */
function RepositoryMcpServerRows({
  environmentId,
  projectId,
  projectName,
  anchor,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Shown when the scope covers several checkouts. */
  readonly projectName: string | undefined;
  /** The first checkout's section carries the settings search anchor. */
  readonly anchor: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environments: allEnvironments } = useEnvironments();
  const syncEnvs = allEnvironments.filter(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig !== null,
  );
  const syncKey = environmentIdsKey(syncEnvs.map((entry) => entry.environmentId));
  const syncStatuses = useAtomValue(profileSyncStatusesAtom(syncKey));
  const syncBindings = useAtomValue(repoBindingsListAtom(syncKey));
  const syncTrustPermissions = useAtomValue(repositoryMcpTrustPermissionsAtom(syncKey));

  const currentSyncIndex = syncEnvs.findIndex((entry) => entry.environmentId === environmentId);
  const currentStatusResult = currentSyncIndex >= 0 ? syncStatuses[currentSyncIndex] : undefined;
  const currentBindingsResult = currentSyncIndex >= 0 ? syncBindings[currentSyncIndex] : undefined;
  const currentProfileId =
    currentStatusResult !== undefined
      ? (AsyncResult.getOrElse(currentStatusResult, () => null)?.profileId ?? null)
      : null;
  const currentRepoScopeKey =
    currentBindingsResult !== undefined
      ? (AsyncResult.getOrElse(currentBindingsResult, () => null)?.bindings.find(
          (binding) => binding.projectId === projectId && binding.boundVia !== "unlinked",
        )?.repoScopeKey ?? null)
      : null;

  const eligiblePeerCheckouts: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly projectId: ProjectId;
  }> = [];
  if (currentProfileId !== null && currentRepoScopeKey !== null) {
    for (let index = 0; index < syncEnvs.length; index += 1) {
      if (index === currentSyncIndex) continue;
      if (!syncTrustPermissions[index]) continue;
      const peerStatusResult = syncStatuses[index];
      const peerBindingsResult = syncBindings[index];
      const peerStatus = peerStatusResult
        ? AsyncResult.getOrElse(peerStatusResult, () => null)
        : null;
      if (peerStatus?.profileId !== currentProfileId) continue;
      const peerBinding = peerBindingsResult
        ? AsyncResult.getOrElse(peerBindingsResult, () => null)?.bindings.find(
            (binding) =>
              binding.repoScopeKey === currentRepoScopeKey && binding.boundVia !== "unlinked",
          )
        : undefined;
      if (!peerBinding) continue;
      eligiblePeerCheckouts.push({
        environmentId: syncEnvs[index]!.environmentId,
        label: syncEnvs[index]!.label,
        projectId: peerBinding.projectId,
      });
    }
  }

  const query = useEnvironmentQuery(
    serverEnvironment.repositoryMcpServers({ environmentId, input: { projectId } }),
    m,
  );
  const canTrust = useAtomValue(
    serverEnvironment.trustRepositoryMcpServer.permissionAtom(environmentId),
  );
  const trust = useAtomCommand(serverEnvironment.trustRepositoryMcpServer, {
    reportFailure: false,
  });
  const [reviewing, setReviewing] = useState<RepositoryMcpServer | null>(null);
  const [selectedPeerIds, setSelectedPeerIds] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const [busy, setBusy] = useState<string | null>(null);
  const openReview = (server: RepositoryMcpServer) => {
    setReviewing(server);
    setSelectedPeerIds(
      server.runsWorkspaceFile
        ? new Set()
        : new Set(eligiblePeerCheckouts.map((peer) => peer.environmentId)),
    );
  };
  if (query.data === null || !query.data.found) {
    return query.error === null ? null : (
      <SettingsSection
        {...(anchor ? { id: "repository-mcp-servers" } : {})}
        title={
          projectName === undefined
            ? gt`Suggested by repository`
            : gt`Suggested by ${{ project: projectName }}`
        }
      >
        <SettingsRow
          title={<T>Couldn't read the repository's .mcp.json</T>}
          description={<span role="alert">{query.error}</span>}
          control={
            <Button variant="outline" size="sm" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }
  const send = async (server: RepositoryMcpServer, sha256: string | null) => {
    setBusy(server.name);
    const result = await trust({
      environmentId,
      input: { projectId, name: server.name, sha256 },
    });
    const failedPeers: string[] = [];
    if (result._tag === "Success" && sha256 !== null && !server.runsWorkspaceFile) {
      for (const peer of eligiblePeerCheckouts) {
        if (!selectedPeerIds.has(peer.environmentId)) continue;
        const peerResult = await trust({
          environmentId: peer.environmentId,
          input: { projectId: peer.projectId, name: server.name, sha256 },
        });
        if (peerResult._tag === "Failure") {
          failedPeers.push(peer.label);
        }
      }
    }
    setBusy(null);
    setReviewing(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          sha256 === null
            ? gt`Couldn't stop trusting ${{ server: server.name }}`
            : gt`Couldn't trust ${{ server: server.name }}`,
        description: formatEnvironmentQueryError(result.cause, m),
      });
      query.refresh();
    } else if (failedPeers.length > 0) {
      toastManager.add({
        type: "warning",
        title: gt`Trusted here, but failed on ${{ machines: failedPeers.join(", ") }}`,
        description: gt`Open repository MCP settings on those machines to trust the server there.`,
      });
    }
  };
  const rows =
    query.data.servers.length === 0 ? (
      <SettingsRow
        title={<T>No servers</T>}
        description={<T>The repository's .mcp.json names none Onicode can read.</T>}
      />
    ) : (
      query.data.servers.map((server) => (
        <SettingsRow
          key={server.name}
          title={
            <McpServerTitle
              name={server.name}
              icon={undefined}
              command={!/^https?:\/\//.test(server.summary)}
            />
          }
          description={server.summary}
          status={<RepositoryMcpServerStatus server={server} />}
          control={
            // A pinned copy keeps running whatever the file now says, so it can always be untrusted.
            !canTrust ||
            (server.state === "suggested" && server.unsupported !== undefined) ? null : (
              <div className="flex items-center gap-1.5">
                {server.state === "trusted" || server.unsupported !== undefined ? null : (
                  <Button
                    size="sm"
                    variant={server.state === "changed" ? "default" : "outline"}
                    disabled={busy !== null}
                    aria-label={
                      server.state === "changed"
                        ? gt`Review the change to ${{ server: server.name }}`
                        : gt`Trust ${{ server: server.name }}`
                    }
                    onClick={() => openReview(server)}
                  >
                    {server.state === "changed" ? <T>Review…</T> : <T>Trust…</T>}
                  </Button>
                )}
                {server.state === "suggested" ? null : (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    aria-busy={busy === server.name}
                    aria-label={gt`Stop trusting ${{ server: server.name }}`}
                    onClick={() => void send(server, null)}
                  >
                    <T>Stop trusting</T>
                  </Button>
                )}
              </div>
            )
          }
          serverScoped
        />
      ))
    );
  return (
    <SettingsSection
      {...(anchor ? { id: "repository-mcp-servers" } : {})}
      title={
        projectName === undefined
          ? gt`Suggested by repository`
          : gt`Suggested by ${{ project: projectName }}`
      }
      description={
        <T>
          Servers this project's .mcp.json names. Onicode starts none of them until you trust it,
          and asks again when the file changes.
        </T>
      }
    >
      {rows}
      <AlertDialog
        open={reviewing !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setReviewing(null);
        }}
      >
        {reviewing === null ? null : (
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {reviewing.state === "changed"
                  ? gt`Trust the new ${{ server: reviewing.name }}?`
                  : gt`Trust ${{ server: reviewing.name }}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                <T>
                  Agents in this project can start it as the file has it now. Onicode keeps this
                  copy and asks again if the file changes.
                </T>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="grid gap-2 px-6 pb-4 text-sm">
              {reviewing.trustedSummary === undefined ? null : (
                <p className="text-muted-foreground">
                  {gt`Trusted until now: ${{ command: reviewing.trustedSummary }}`}
                </p>
              )}
              <code className="rounded-md bg-muted px-2 py-1.5 font-mono text-xs break-all">
                {reviewing.summary}
              </code>
              {reviewing.variables.length === 0 ? null : (
                <p className="text-muted-foreground">
                  {gt`Sets ${{ variables: reviewing.variables.join(", ") }}.`}
                </p>
              )}
              {reviewing.runsWorkspaceFile ? (
                <div className="space-y-1">
                  <p className="text-warning-foreground">
                    <T>
                      It runs a file in this project, which can change without the entry changing,
                      so only Full access threads start it.
                    </T>
                  </p>
                  {eligiblePeerCheckouts.length > 0 ? (
                    <p className="text-xs text-muted-foreground">
                      <T>
                        Runs a file in the workspace: review and trust this server separately on
                        each machine.
                      </T>
                    </p>
                  ) : null}
                </div>
              ) : eligiblePeerCheckouts.length > 0 ? (
                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    <T>Also trust on:</T>
                  </p>
                  <div className="space-y-1.5">
                    {eligiblePeerCheckouts.map((peer) => {
                      const checkboxId = `repo-mcp-fanout-${peer.environmentId}`;
                      return (
                        <div key={peer.environmentId} className="flex items-center gap-2">
                          <Checkbox
                            id={checkboxId}
                            checked={selectedPeerIds.has(peer.environmentId)}
                            disabled={busy !== null}
                            onCheckedChange={(next) => {
                              setSelectedPeerIds((previous) => {
                                const updated = new Set(previous);
                                if (next === true) updated.add(peer.environmentId);
                                else updated.delete(peer.environmentId);
                                return updated;
                              });
                            }}
                          />
                          <label
                            htmlFor={checkboxId}
                            className="cursor-pointer text-xs text-foreground"
                          >
                            {peer.label}
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              {reviewing.replaces === undefined ? null : (
                <p className="text-muted-foreground">
                  {reviewing.replaces === "environment" ? (
                    <T>It replaces the environment's server of that name in this project.</T>
                  ) : (
                    <T>It replaces this project's own server of that name.</T>
                  )}
                </p>
              )}
            </div>
            <AlertDialogFooter>
              <AlertDialogClose
                disabled={busy !== null}
                render={<Button variant="outline" disabled={busy !== null} />}
              >
                <T>Cancel</T>
              </AlertDialogClose>
              <Button
                disabled={busy !== null}
                onClick={() => void send(reviewing, reviewing.sha256)}
              >
                {busy !== null && <Spinner size="sm" />}
                <T>Trust</T>
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        )}
      </AlertDialog>
    </SettingsSection>
  );
}

function RepositoryMcpServerStatus({ server }: { readonly server: RepositoryMcpServer }) {
  if (server.unsupported === "sse") return <T>Uses SSE, which Onicode doesn't support.</T>;
  if (server.unsupported === "invalid") return <T>Onicode can't read this entry.</T>;
  switch (server.state) {
    case "suggested":
      return <T>Not trusted, so no agent gets it.</T>;
    case "changed":
      return (
        <T>
          Changed in the repository since you trusted it. Agents keep the trusted copy until you
          review the change.
        </T>
      );
    case "trusted":
      return server.runsWorkspaceFile ? (
        <T>Trusted. It runs a file in this project, so only Full access threads start it.</T>
      ) : (
        <T>Trusted. Every agent in this project gets it.</T>
      );
  }
}

/** A server's name with its icon: the one it advertises or its site's, else what kind it is. */
function McpServerTitle({
  name,
  icon,
  command,
  dimmed = false,
}: {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
  readonly dimmed?: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <McpServerIcon
        icon={icon}
        command={command}
        className={cn("size-4", dimmed && "opacity-55")}
      />
      <SharedTooltipTrigger
        render={
          <span
            className={cn(
              "min-w-0 truncate text-sm leading-5 font-medium",
              dimmed ? "text-muted-foreground" : "text-foreground",
            )}
          />
        }
        label={name}
        align="start"
      >
        {name}
      </SharedTooltipTrigger>
    </span>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({
  sources,
  dimmed = false,
}: {
  readonly sources: ReadonlyArray<AgentMcpServerSource>;
  readonly dimmed?: boolean;
}) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center gap-1", dimmed && "opacity-60")}
    >
      {agents.map((source) => (
        <ProviderInstanceIcon
          key={source.driver}
          driverKind={source.driver}
          displayName={source.agent}
          badgeContent="none"
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

/** An agent with its logo, as the filter lists it. */
function AgentOption({ source }: { readonly source: AgentMcpServerSource | undefined }) {
  if (source === undefined) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <ProviderInstanceIcon
        driverKind={source.driver}
        displayName={source.agent}
        badgeContent="none"
        iconClassName="size-3.5"
      />
      {source.agent}
    </span>
  );
}
