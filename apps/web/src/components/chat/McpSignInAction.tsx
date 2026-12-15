import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type McpStartupFailure,
  type ProviderThreadId,
  type ThreadId,
} from "@onicode/contracts";
import { mcpSignInDismissalPatch } from "@onicode/client-runtime/mcp-servers";
import { useAtomValue } from "@effect/atom-react";
import { writeAgentMcpServerOff } from "@onicode/client-runtime/state/server";
import { isAgentMcpServerOff, isOniMcpServer } from "@onicode/shared/agentTools";
import { T, useGT, getMessages } from "gt-react";
import { useState, type KeyboardEvent } from "react";

import { useEnvironment } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { InlineButton } from "../ui/button";
import { useMcpSignInDialog } from "./McpSignInDialog";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/**
 * Signs an MCP server in from the notice that says it needs one. "Turn off" keeps the agent's
 * own server out of Onicode's sessions on this environment without editing its config; a server Onicode
 * gives agents offers "Don't ask again", which stops the notice until it is signed in.
 */
export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  onicode,
  noticeAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  readonly onicode?: true | undefined;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
}) {
  const gt = useGT();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedIn = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const capabilities = useEnvironment(environmentId)?.serverConfig?.environment.capabilities;
  const supportsAtomicDismissals = capabilities?.mcpSignInDismissalChanges === true;
  const supportsAtomicDisabledAgentMcpServers =
    capabilities?.disabledAgentMcpServerChanges === true;
  const canDismiss = canWriteSettings && !isManagedSettingPath(policy, "dismissedMcpSignIns");
  const canTurnOff = canWriteSettings && !isManagedSettingPath(policy, "disabledAgentMcpServers");
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const dismissedServers = settings?.dismissedMcpSignIns;
  // A server Onicode gives agents is switched in Settings → Tools; the agent's own one is turned off.
  // Codex config overrides split keys on every dot, so a dotted name cannot be turned off there.
  const managedByOnicode =
    onicode === true || (settings != null && isOniMcpServer(settings, server));
  const ownServer = settings != null && !managedByOnicode && !server.includes(".");
  const turnedOff = settings != null && !managedByOnicode && isAgentMcpServerOff(settings, server);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [dismissing, setDismissing] = useState(false);
  if (!allowed) return null;

  return (
    <>
      {signedIn ? (
        <span className="shrink-0 text-sm text-success-foreground">
          <T>Signed in</T>
        </span>
      ) : turnedOff ? (
        <span className="shrink-0 text-sm text-muted-foreground">
          <T context="an MCP server agents no longer load">Turned off</T>
        </span>
      ) : (
        <>
          <McpSessionSignIn
            environmentId={environmentId}
            target={{ threadId, providerThreadId }}
            server={server}
          />
          {canTurnOff && settings != null && ownServer ? (
            <InlineButton
              aria-label={gt`Turn off ${{ server }} for agents in Onicode`}
              onClick={(event) => {
                event.stopPropagation();
                void writeAgentMcpServerOff(
                  environmentId,
                  settings.disabledAgentMcpServers,
                  { server, off: true },
                  (patch) => updateSettings({ environmentId, input: { patch } }),
                  { supportsAtomicChanges: supportsAtomicDisabledAgentMcpServers },
                );
              }}
              onKeyDown={stopRowToggle}
            >
              <T context="stops agents loading an MCP server">Turn off</T>
            </InlineButton>
          ) : canDismiss && dismissedServers !== undefined && !dismissedServers.includes(server) ? (
            <InlineButton
              aria-label={gt`Don't ask to sign in to ${{ server }} again`}
              disabled={dismissing}
              onClick={(event) => {
                event.stopPropagation();
                if (dismissing) return;
                setDismissing(true);
                void updateSettings({
                  environmentId,
                  input: {
                    patch: mcpSignInDismissalPatch({
                      server,
                      dismissed: true,
                      currentDismissed: dismissedServers,
                      supportsAtomicChanges: supportsAtomicDismissals,
                    }),
                  },
                }).finally(() => setDismissing(false));
              }}
              onKeyDown={stopRowToggle}
            >
              <T>Don't ask again</T>
            </InlineButton>
          ) : null}
        </>
      )}
    </>
  );
}

export function McpSessionSignIn({
  environmentId,
  target,
  server,
}: {
  readonly environmentId: EnvironmentId;
  readonly target: McpStartupFailure["signIn"];
  readonly server: string;
}) {
  const gt = useGT();
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = target && { ...target, server };
  const { begin, dialog } = useMcpSignInDialog(
    input
      ? {
          server,
          start: async () => {
            const result = await start({ environmentId, input });
            return result._tag === "Failure"
              ? {
                  ok: false,
                  message: formatEnvironmentQueryError(result.cause, await getMessages()),
                }
              : { ok: true, value: result.value.authorizationUrl };
          },
          complete: async (callbackUrl) => {
            const result = await complete({ environmentId, input: { ...input, callbackUrl } });
            return result._tag === "Failure"
              ? {
                  ok: false,
                  message: formatEnvironmentQueryError(result.cause, await getMessages()),
                }
              : { ok: true, value: result.value };
          },
        }
      : null,
  );
  return (
    <>
      {target ? (
        <InlineButton
          aria-label={gt`Sign in to ${{ server }}`}
          onClick={(event) => {
            event.stopPropagation();
            void begin();
          }}
          onKeyDown={stopRowToggle}
        >
          <T>Sign in</T>
        </InlineButton>
      ) : null}
      {dialog}
    </>
  );
}
