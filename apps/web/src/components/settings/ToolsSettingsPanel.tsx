import {
  mcpServerTransportSummary,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentMcpServerSource,
  type EnvironmentId,
  type McpGatewayServer,
  type McpServerConfig,
  type McpServerTransport,
  type ProjectId,
  type RepositoryMcpServer,
} from "@onicode/contracts";
import { AuthSettingsWriteScope, isManagedSettingPath } from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { EllipsisIcon, PlusIcon } from "~/icons";
import { type ReactNode, useEffect, useState } from "react";

import { useEnvironment } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useMcpSignInDialog } from "../chat/McpSignInDialog";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { ManagedControl, ManagedNotice } from "../ManagedPolicy";
import { McpServerIcon } from "../McpServerIcon";
import { useMcpServerDialog } from "./McpServerDialog";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { settingsScopeCheckoutLabel } from "./settingsScopeAxis";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * Settings → Tools: the environment's own MCP servers, which every agent there gets, the sign-ins
 * Onicode holds for them, and the servers agents load from their own configs, ready to add.
 */
export function ToolsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="mcp-servers" title={gt`MCP servers`}>
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <ToolsSections key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function ToolsSections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const capabilities = useEnvironment(environmentId)?.serverConfig?.environment.capabilities;
  // Reading the file needs the same permission, and a server that answers it.
  const showsRepositoryServers = canManage && capabilities?.repositoryMcpServers === true;
  const configs = settings?.mcpServers ?? {};
  const names = new Set(Object.keys(configs));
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
  // Servers are environment-wide, like the other settings a project scope can't change.
  const canEdit =
    canManage &&
    canWriteSettings &&
    settings !== null &&
    scope.kind !== "project" &&
    scope.kind !== "checkout";
  const policy = useManagedPolicy(environmentId);
  // A locked server keeps its sign-in too: removing it would sign out, then fail to save.
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const checkouts =
    scope.kind === "project" || scope.kind === "checkout"
      ? scope.members.filter((member) => member.environmentId === environmentId)
      : [];

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="mcp-servers"
        title={gt`MCP servers`}
        headerAction={
          canManage ? (
            <ManagedControl reason={addLockedReason}>
              <Button size="sm" variant="outline" disabled={!canEdit} onClick={servers.add}>
                <PlusIcon aria-hidden />
                <T>Add server</T>
              </Button>
            </ManagedControl>
          ) : null
        }
      >
        <McpServerRows
          environmentId={environmentId}
          configs={configs}
          canManage={canManage}
          canEdit={canEdit}
          lockedReason={lockedReason}
          onEdit={servers.edit}
          signInNext={signInNext}
          onSignInNextHandled={() => setSignInNext(null)}
        />
      </SettingsSection>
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
          canAdd={canEdit}
          addLockedReason={addLockedReason}
          onImport={servers.importServer}
        />
      ) : null}
      {servers.dialog}
    </SettingsPageContainer>
  );
}

/** Own entries only: a name such as `constructor` would otherwise read `Object.prototype`. */
const configOf = (configs: Readonly<Record<string, McpServerConfig>>, name: string) =>
  Object.hasOwn(configs, name) ? configs[name] : undefined;

function McpServerRows({
  environmentId,
  configs,
  canManage,
  canEdit,
  lockedReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  /** Why an administrator's policy keeps this server as it is, if it does. */
  readonly lockedReason: (name: string) => string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  readonly signInNext: string | null;
  readonly onSignInNextHandled: () => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId, input: {} }),
    useMessages(),
  );
  if (query.data === null) {
    return query.error === null ? (
      <SettingsRow
        title={<T>Checking your MCP servers…</T>}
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
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <SettingsRow
        title={<T>No MCP servers</T>}
        description={<T>Add one here, or from the servers your agents use below.</T>}
      />
    );
  }
  const gatewayEnabled = query.data.enabled;
  return query.data.servers.map((server) => (
    <McpGatewayServerRow
      key={server.name}
      environmentId={environmentId}
      server={server}
      gatewayEnabled={gatewayEnabled}
      config={configOf(configs, server.name)}
      canManage={canManage}
      canEdit={canEdit}
      lockedReason={lockedReason(server.name)}
      onEdit={onEdit}
      signInNext={signInNext === server.name}
      onSignInNextHandled={onSignInNextHandled}
      onRecheck={() => query.refresh()}
    />
  ));
}

function McpGatewayServerRow({
  environmentId,
  server,
  gatewayEnabled,
  config,
  canManage,
  canEdit,
  lockedReason,
  onEdit,
  signInNext,
  onSignInNextHandled,
  onRecheck,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
  /** The gateway serves every agent; without it only code-mode scripts reach a signed-in server. */
  readonly gatewayEnabled: boolean;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  /** Changing the server also needs settings:write, and the environment selected. */
  readonly canEdit: boolean;
  /** Its settings are locked: no Edit or Remove, since Remove signs out before saving. */
  readonly lockedReason: string | undefined;
  readonly onEdit: (name: string, config: McpServerConfig) => void;
  /** It was just added: start its sign-in if it offers one. */
  readonly signInNext: boolean;
  readonly onSignInNextHandled: () => void;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, { reportFailure: false });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    reportFailure: false,
  });
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  const save = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [signingOut, setSigningOut] = useState(false);
  const [removing, setRemoving] = useState<"confirm" | "busy" | null>(null);
  const input = { server: server.name };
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
  const remove = async () => {
    setRemoving("busy");
    // The sign-in goes first: a removed server's grant would outlive it, unreachable. Any HTTP
    // server, since another client may have signed it in after this list was read.
    const signedOut =
      config?.transport.type === "http" ? await signOut({ environmentId, input }) : undefined;
    const result =
      signedOut?._tag === "Failure"
        ? signedOut
        : await save({
            environmentId,
            input: { patch: { mcpServers: { [server.name]: null } } },
          });
    setRemoving(null);
    toastManager.add(
      result._tag === "Failure"
        ? {
            type: "error",
            title: gt`Couldn't remove ${{ server: server.name }}`,
            description: formatEnvironmentQueryError(result.cause, m),
          }
        : { type: "success", title: gt`Removed ${{ server: server.name }}` },
    );
  };

  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (!signInNext) return;
    onSignInNextHandled();
    if (offersSignIn && canManage) void begin();
  }, [signInNext, offersSignIn, canManage, begin, onSignInNextHandled]);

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
    ) : offersSignIn ? (
      <Button
        size="sm"
        aria-label={gt`Sign in to ${{ server: server.name }}`}
        onClick={() => void begin()}
      >
        <T>Sign in</T>
      </Button>
    ) : server.signIn === "unreachable" ? (
      <Button
        variant="outline"
        size="sm"
        aria-label={gt`Check ${{ server: server.name }} again`}
        onClick={onRecheck}
      >
        <T>Check again</T>
      </Button>
    ) : null;
  const control = !canManage ? null : (
    <div className="flex items-center gap-1.5">
      {signInControl}
      {config === undefined ? null : (
        <Menu>
          <ManagedControl reason={lockedReason}>
            <MenuTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={!canEdit}
                  aria-label={gt`More for ${{ server: server.name }}`}
                />
              }
            >
              <EllipsisIcon aria-hidden />
            </MenuTrigger>
          </ManagedControl>
          <MenuPopup align="end">
            <MenuItem onClick={() => onEdit(server.name, config)}>
              <T>Edit</T>
            </MenuItem>
            <MenuItem variant="destructive" onClick={() => setRemoving("confirm")}>
              <T>Remove</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </div>
  );

  return (
    <>
      <SettingsRow
        title={
          <McpServerTitle
            name={server.name}
            icon={server.icon}
            command={config?.transport.type === "stdio"}
          />
        }
        description={server.summary}
        status={
          lockedReason === undefined && server.usedThroughCodeMode !== true ? (
            <McpGatewayServerStatus
              server={server}
              gatewayEnabled={gatewayEnabled}
              config={config}
            />
          ) : (
            <div className="grid gap-1">
              <McpGatewayServerStatus
                server={server}
                gatewayEnabled={gatewayEnabled}
                config={config}
              />
              {server.usedThroughCodeMode ? (
                <span>
                  <T>Used through code mode: scripts call it through Onicode.</T>
                </span>
              ) : null}
              {lockedReason === undefined ? null : <ManagedNotice>{lockedReason}</ManagedNotice>}
            </div>
          )
        }
        control={control}
      />
      {dialog}
      <AlertDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && removing !== "busy") setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Remove ${{ server: server.name }}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {server.signIn === "signed-in" ? (
                <T>Agents stop getting it from Onicode, and Onicode signs out of it.</T>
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

function McpGatewayServerStatus({
  server,
  gatewayEnabled,
  config,
}: {
  readonly server: McpGatewayServer;
  readonly gatewayEnabled: boolean;
  readonly config: McpServerConfig | undefined;
}) {
  // Only an older server, where code mode was a Labs switch, sends `labs-off`. Without an OAuth
  // sign-in, updating it changes nothing for the server.
  const unavailable =
    server.unavailable === "labs-off" &&
    (server.signIn === "no-sign-in" || server.signIn === "unreachable")
      ? undefined
      : server.unavailable;
  switch (unavailable) {
    case "turned-off":
      return server.signIn === "signed-in" ? (
        <T>Turned off in settings. Onicode still holds its sign-in.</T>
      ) : (
        <T>Turned off in settings.</T>
      );
    case "runs-locally":
      return <T>Runs on this machine; Onicode starts it for scripts.</T>;
    case "insecure-address":
      return <T>Plain HTTP to another machine; Onicode won't send it a sign-in.</T>;
    case "labs-off":
      return server.signIn === "signed-in" ? (
        <T>Signed in. Update Onicode on that machine for agents to use it.</T>
      ) : (
        <T>Update Onicode on that machine to sign in here.</T>
      );
    case undefined:
      switch (server.signIn) {
        // Code mode alone signs in for its scripts; the row's code-mode line says so.
        case "signed-in":
          return gatewayEnabled ? (
            <T>Signed in. Every agent reaches it through Onicode.</T>
          ) : (
            <T>Signed in.</T>
          );
        case "signed-out":
          return gatewayEnabled ? (
            <T>Signs in with OAuth. Sign in once and every agent can use it.</T>
          ) : (
            <T>Signs in with OAuth.</T>
          );
        case "unreachable":
          return <T>Couldn't reach it to check for a sign-in.</T>;
        case "no-sign-in":
          return config?.transport.type === "http" && config.transport.headers.length > 0 ? (
            <T>Uses the headers set here. Every agent gets it.</T>
          ) : (
            <T>Needs no sign-in. Every agent gets it.</T>
          );
      }
  }
}

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

// Arguments compare one by one: `["a b"]` and `["a", "b"]` show the same command line.
function sameAddress(found: McpServerTransport, saved: McpServerTransport) {
  if (found.type === "http" || saved.type === "http") {
    return found.type === "http" && saved.type === "http" && found.url === saved.url;
  }
  return (
    found.command === saved.command &&
    found.args.length === saved.args.length &&
    found.args.every((arg, index) => arg === saved.args[index])
  );
}

// Variables or headers match by name, and `${NAME}` references by value too; a written value
// is re-entered on import, so it can't be compared.
function sameVariables(found: McpServerTransport, saved: McpServerTransport) {
  const ours = variablesOf(saved);
  const theirs = variablesOf(found);
  return (
    ours.length === theirs.length &&
    theirs.every((variable) =>
      ours.some(
        (own) => own.name === variable.name && (variable.sensitive || own.value === variable.value),
      ),
    )
  );
}

function AgentMcpServerRows({
  environmentId,
  configs,
  canAdd,
  addLockedReason,
  onImport,
}: {
  readonly environmentId: EnvironmentId;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canAdd: boolean;
  readonly addLockedReason: string | undefined;
  readonly onImport: (server: AgentMcpServer, name: string) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId, input: {} }),
    useMessages(),
  );
  const [agentFilter, setAgentFilter] = useState<string>("all");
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
          title={<T>Reading your agents' configs…</T>}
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
  // Added when Onicode has it at the same address under the agent's name, or the suffixed name an
  // import picks when that one is taken; another server sharing the name is offered.
  const inOni = (server: AgentMcpServer) => {
    const transport = server.transport;
    if (transport === undefined) return false;
    const base = suggestMcpServerName(server.name, new Set());
    return Object.entries(configs).some(
      ([name, config]) =>
        (name === base ||
          (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))) &&
        sameAddress(transport, config.transport) &&
        sameVariables(transport, config.transport),
    );
  };
  // The agents found, once each, in the order they first appear.
  const agents = [
    ...new Map(
      query.data.servers
        .flatMap((server) => server.sources)
        .map((source) => [source.driver, source]),
    ).values(),
  ];
  const shown = agents.some((source) => source.driver === agentFilter) ? agentFilter : "all";
  const servers = query.data.servers
    .filter((server) => shown === "all" || server.sources.some((source) => source.driver === shown))
    .toSorted((left, right) => Number(inOni(left)) - Number(inOni(right)));
  if (servers.length === 0) {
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
  const rows = servers.map((server) => {
    const sources = server.sources
      .map((source) =>
        source.project === undefined ? source.agent : `${source.agent} · ${source.project}`,
      )
      .join(", ");
    const added = inOni(server);
    return (
      <SettingsRow
        key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
        title={
          <McpServerTitle
            name={server.name}
            icon={server.icon}
            command={server.transport?.type === "stdio"}
          />
        }
        description={
          server.transport === undefined ? undefined : mcpServerTransportSummary(server.transport)
        }
        status={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <AgentIcons sources={server.sources} />
            {added
              ? gt`Already in Onicode. From ${{ agents: sources }}.`
              : server.unsupported === "sse"
                ? gt`Uses SSE, which Onicode doesn't support. From ${{ agents: sources }}.`
                : gt`From ${{ agents: sources }}.`}
          </span>
        }
        control={
          added || server.transport === undefined ? null : (
            <ManagedControl reason={addLockedReason}>
              <Button
                size="sm"
                variant="outline"
                aria-label={gt`Add ${{ server: server.name }} to Onicode`}
                disabled={!canAdd}
                onClick={() => onImport(server, suggestMcpServerName(server.name, names))}
              >
                <T>Add to Onicode</T>
              </Button>
            </ManagedControl>
          )
        }
        serverScoped
      />
    );
  });
  return section(rows, filter);
}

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
  const [busy, setBusy] = useState<string | null>(null);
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
                    onClick={() => setReviewing(server)}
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
                <p className="text-warning-foreground">
                  <T>
                    It runs a file in this project, which can change without the entry changing, so
                    only Full access threads start it.
                  </T>
                </p>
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
}: {
  readonly name: string;
  readonly icon: string | undefined;
  readonly command: boolean;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <McpServerIcon icon={icon} command={command} />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}

/** The agents whose configs name a server, once each; their names follow in the text. */
function AgentIcons({ sources }: { readonly sources: ReadonlyArray<AgentMcpServerSource> }) {
  const agents = [...new Map(sources.map((source) => [source.driver, source])).values()];
  return (
    <span aria-hidden className="inline-flex items-center gap-1">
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
