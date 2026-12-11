import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ProviderThreadId,
  type ThreadId,
} from "@onicode/contracts";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import { mcpSignInDismissalPatch } from "@onicode/client-runtime/mcp-servers";
import { writeAgentMcpServerOff } from "@onicode/client-runtime/state/server";
import { isOniMcpServer } from "@onicode/shared/agentTools";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { ScrollView } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { LabeledConnectionField } from "../connection/ConnectionFormField";

export interface McpSignInTarget {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  readonly onicode?: true | undefined;
}

/**
 * Signs an agent's MCP server in from the notice that says it needs one. The
 * agent keeps the credential; the user approves in a browser, then pastes back
 * the address it lands on, which is often a localhost page on another machine.
 */
export function McpSignInSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly target: McpSignInTarget;
  readonly onClose: () => void;
}) {
  const start = useAtomCommand(threadEnvironment.mcpSignInStart, {
    label: "start MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const complete = useAtomCommand(threadEnvironment.mcpSignInComplete, {
    label: "finish MCP sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const policy = config?.managedPolicy;
  const canWriteSettings = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const canDismiss = canWriteSettings && !isManagedSettingPath(policy, "dismissedMcpSignIns");
  const canTurnOff = canWriteSettings && !isManagedSettingPath(policy, "disabledAgentMcpServers");
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(props.environmentId));
  const dismissedServers = settings?.dismissedMcpSignIns;
  // A server Onicode gives agents is switched in Settings; the agent's own one is turned off.
  // Codex config overrides split keys on every dot, so a dotted name cannot be turned off there.
  const ownServer =
    settings != null &&
    props.target.onicode !== true &&
    !isOniMcpServer(settings, props.target.server) &&
    !props.target.server.includes(".");
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "stop MCP sign-in notices",
    reportFailure: false,
    reportDefect: false,
  });
  const turnOff =
    canTurnOff && settings != null && ownServer
      ? () =>
          writeAgentMcpServerOff(
            props.environmentId,
            settings.disabledAgentMcpServers,
            { server: props.target.server, off: true },
            (patch) =>
              updateSettings({
                environmentId: props.environmentId,
                input: { patch },
              }),
            {
              supportsAtomicChanges:
                config?.environment.capabilities.disabledAgentMcpServerChanges === true,
            },
          )
      : undefined;
  const dismiss =
    turnOff === undefined &&
    canDismiss &&
    dismissedServers !== undefined &&
    !dismissedServers.includes(props.target.server)
      ? () =>
          updateSettings({
            environmentId: props.environmentId,
            input: {
              patch: mcpSignInDismissalPatch({
                server: props.target.server,
                dismissed: true,
                currentDismissed: dismissedServers,
                supportsAtomicChanges:
                  config?.environment.capabilities.mcpSignInDismissalChanges === true,
              }),
            },
          })
      : undefined;
  return (
    <McpSignInFlowSheet
      server={props.target.server}
      start={() => start({ environmentId: props.environmentId, input: props.target })}
      complete={(callbackUrl) =>
        complete({
          environmentId: props.environmentId,
          input: { ...props.target, callbackUrl },
        })
      }
      turnOff={turnOff}
      dismiss={dismiss}
      onClose={props.onClose}
    />
  );
}

/**
 * Signs one of an environment's MCP servers in from Settings → Environment → MCP servers.
 */
export function McpGatewaySignInSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  readonly onClose: () => void;
}) {
  const start = useAtomCommand(serverEnvironment.mcpGatewaySignInStart, {
    label: "start MCP gateway sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  const complete = useAtomCommand(serverEnvironment.mcpGatewaySignInComplete, {
    label: "finish MCP gateway sign-in",
    reportFailure: false,
    reportDefect: false,
  });
  return (
    <McpSignInFlowSheet
      server={props.server}
      start={() => start({ environmentId: props.environmentId, input: { server: props.server } })}
      complete={(callbackUrl) =>
        complete({
          environmentId: props.environmentId,
          input: { server: props.server, callbackUrl },
        })
      }
      onClose={props.onClose}
    />
  );
}

function McpSignInFlowSheet(props: {
  readonly server: string;
  readonly start: () => Promise<
    AtomCommandResult<{ readonly authorizationUrl: string | null }, unknown>
  >;
  readonly complete: (callbackUrl: string) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly turnOff?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  readonly dismiss?: (() => Promise<AtomCommandResult<unknown, unknown>>) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { server } = props;
  const [url, setUrl] = useState<string | null>(null);
  const [callbackUrl, setCallbackUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A result that lands after the sheet closed must not open a browser or report anything.
  const closed = useRef(false);
  const close = () => {
    closed.current = true;
    props.onClose();
  };

  const failed = (result: AtomCommandResult<unknown, unknown> & { readonly _tag: "Failure" }) => {
    if (isAtomCommandInterrupted(result)) return;
    setError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("The sign-in couldn't continue. Try again.")),
    );
  };
  // The command marks the server signed in, which every notice and settings row reflects.
  const signedIn = () => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    close();
  };
  const openSignInPage = async () => {
    setBusy(true);
    setError(null);
    let page = url;
    if (page === null) {
      const result = await props.start();
      if (closed.current) return;
      if (result._tag === "Failure") {
        setBusy(false);
        failed(result);
        return;
      }
      if (result.value.authorizationUrl === null) {
        setBusy(false);
        signedIn();
        return;
      }
      page = result.value.authorizationUrl;
      setUrl(page);
    }
    setBusy(false);
    if (!(await tryOpenExternalUrl(page, "provider-auth"))) {
      setError(gt`Could not open the sign-in page.`);
    }
  };
  const finish = async () => {
    const pasted = callbackUrl.trim();
    if (pasted.length === 0) return;
    setBusy(true);
    setError(null);
    const result = await props.complete(pasted);
    if (closed.current) return;
    setBusy(false);
    if (result._tag === "Success") signedIn();
    else failed(result);
  };

  return (
    <Sheet title={gt`Sign in to ${{ server }}`} onClose={close}>
      <ScrollView
        className="flex-1 bg-sheet-solid"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-5 p-5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          <T>
            Approve access in your browser. It then opens a page that may not load: copy that page's
            address and paste it here.
          </T>
        </Text>
        <Button
          label={gt`Open sign-in page`}
          icon="globe"
          tone="secondary"
          disabled={busy}
          onPress={() => void openSignInPage()}
          fullWidth
        />
        {url !== null ? (
          <LabeledConnectionField label={gt`Final localhost URL`}>
            <TextInput
              accessibilityLabel={gt`Address of the page your browser opened`}
              placeholder="http://…/callback?code=…"
              value={callbackUrl}
              onChangeText={setCallbackUrl}
              editable={!busy}
              autoCorrect={false}
              autoCapitalize="none"
              keyboardType="url"
              spellCheck={false}
              returnKeyType="done"
              onSubmitEditing={() => void finish()}
            />
          </LabeledConnectionField>
        ) : null}
        {error !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {error}
          </Text>
        ) : null}
        {url !== null ? (
          <Button
            label={gt`Finish sign-in`}
            tone="primary"
            loading={busy}
            disabled={busy || callbackUrl.trim().length === 0}
            onPress={() => void finish()}
            fullWidth
          />
        ) : null}
        {props.turnOff !== undefined ? (
          <Button
            label={gt`Turn off`}
            accessibilityLabel={gt`Turn off ${{ server }} for agents in Onicode`}
            tone="secondary"
            disabled={busy}
            onPress={async () => {
              const turnOff = props.turnOff;
              if (turnOff === undefined) return;
              setBusy(true);
              setError(null);
              const result = await turnOff();
              if (closed.current) return;
              setBusy(false);
              if (result._tag === "Success") close();
              else failed(result);
            }}
            fullWidth
          />
        ) : props.dismiss !== undefined ? (
          <Button
            label={gt`Don't ask again`}
            tone="secondary"
            disabled={busy}
            onPress={async () => {
              const dismiss = props.dismiss;
              if (dismiss === undefined) return;
              setBusy(true);
              setError(null);
              const result = await dismiss();
              if (closed.current) return;
              setBusy(false);
              if (result._tag === "Success") close();
              else failed(result);
            }}
            fullWidth
          />
        ) : null}
        <Button label={gt`Cancel`} tone="secondary" onPress={close} fullWidth />
      </ScrollView>
    </Sheet>
  );
}
