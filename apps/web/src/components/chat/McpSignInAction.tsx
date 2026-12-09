import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ProviderThreadId,
  type ThreadId,
} from "@onicode/contracts";
import { mcpSignInDismissalPatch } from "@onicode/client-runtime/mcp-servers";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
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
 * Signs an MCP server in from the notice that says it needs one. The agent keeps the
 * credential, or Onicode does when the Labs MCP gateway serves the server. "Don't ask again" stops
 * the notice in new threads on this environment, until the server is signed in.
 */
export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  noticeAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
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
  const supportsAtomicDismissals =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities
      .mcpSignInDismissalChanges === true;
  const canDismiss = canWriteSettings && !isManagedSettingPath(policy, "dismissedMcpSignIns");
  const dismissedServers = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
  )?.dismissedMcpSignIns;
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [dismissing, setDismissing] = useState(false);
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, { reportFailure: false });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, { reportFailure: false });
  const input = { threadId, providerThreadId, server };
  const { begin, dialog } = useMcpSignInDialog({
    server,
    start: async () => {
      const result = await start({ environmentId, input });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause) }
        : { ok: true, value: result.value.authorizationUrl };
    },
    complete: async (callbackUrl) => {
      const result = await complete({ environmentId, input: { ...input, callbackUrl } });
      return result._tag === "Failure"
        ? { ok: false, message: formatEnvironmentQueryError(result.cause) }
        : { ok: true, value: result.value };
    },
  });
  if (!allowed) return null;

  return (
    <>
      {signedIn ? (
        <span className="shrink-0 text-sm text-success-foreground">
          <T>Signed in</T>
        </span>
      ) : (
        <>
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
          {canDismiss && dismissedServers !== undefined && !dismissedServers.includes(server) ? (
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
      {dialog}
    </>
  );
}
