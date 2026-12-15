import {
  contextCategoryAccents,
  contextCategoryDetail,
  contextUsageMcpTokensByServer,
  mcpServerCanAuthenticate,
} from "@onicode/client-runtime/provider-session-views";
import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderContextUsage,
  ProviderMcpServer,
  ProviderMcpServerAction,
  ThreadId,
} from "@onicode/contracts";
import { formatTokens } from "@onicode/shared/usageFormat";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { type M, msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { contextChipAccent, contextChipPresentation } from "../../lib/composerChipPresentation";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { providerSessionEnvironment } from "../../state/providerSession";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

export type SessionTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function SheetBody(props: { readonly children: React.ReactNode }) {
  const insets = useSafeAreaInsets();
  return (
    <ScreenContent>
      <ScrollView
        nestedScrollEnabled
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-3 px-5 pb-6"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
      >
        {props.children}
      </ScrollView>
    </ScreenContent>
  );
}

export function Muted(props: {
  readonly children: React.ReactNode;
  readonly className?: string;
  readonly numberOfLines?: number;
}) {
  return (
    <Text
      textRole="footnote"
      numberOfLines={props.numberOfLines}
      className={cn("text-foreground-muted", props.className)}
    >
      {props.children}
    </Text>
  );
}

/** `/context`: what the thread's live agent session carries, by category. */
export function ThreadContextUsageSheet({ route }: StaticScreenProps<SessionTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const query = useEnvironmentQuery(
    providerSessionEnvironment.contextUsage({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const usage = query.data;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`Context window`} onClose={() => navigation.goBack()} />
      <SheetBody>
        {query.error !== null ? (
          <Text className="text-danger-foreground">{query.error}</Text>
        ) : usage === null ? (
          <Muted>
            <T>Loading…</T>
          </Muted>
        ) : (
          <ContextBreakdown
            usage={usage}
            onManageMcp={() => navigation.dispatch(StackActions.push("ThreadMcpServers", target))}
          />
        )}
        <Button
          label={gt`Refresh`}
          size="compact"
          disabled={query.isPending}
          onPress={query.refresh}
        />
      </SheetBody>
    </View>
  );
}

function ContextBreakdown(props: {
  readonly usage: ProviderContextUsage;
  readonly onManageMcp: () => void;
}) {
  const { usage } = props;
  const gt = useGT();
  const [expanded, setExpanded] = useState<string | null>(null);
  const theme = useUniwindTheme();
  // Parts wear the context chip colors, solved for this theme like the chips; the rest stay grey.
  const categories = contextCategoryAccents(usage.categories)
    .filter(({ category }) => category.tokens > 0)
    .map(({ category, accent }) => ({
      category,
      color:
        accent !== null
          ? contextChipAccent(
              contextChipPresentation(accent).accent,
              theme,
              theme["--color-foreground"],
            )
          : category.kind === "used"
            ? theme["--color-foreground-muted"]
            : category.kind === "free"
              ? theme["--color-subtle"]
              : theme["--color-foreground-tertiary"],
    }));
  const max = Math.max(usage.maxTokens, 1);
  return (
    <View className="gap-3">
      <Muted>
        {gt`${{ model: usage.model }} · ${{ used: formatTokens(usage.totalTokens) }} of ${{ max: formatTokens(usage.maxTokens) }} tokens (${{ percent: Math.round(usage.percentage) }}%)`}
      </Muted>
      <View className="h-2 flex-row overflow-hidden rounded-full bg-subtle">
        {/* Deferred tools load on demand, so they take no room until used. */}
        {categories.map(({ category, color }) =>
          category.kind === "deferred" ? null : (
            <View
              key={category.id ?? category.name}
              style={{ width: `${(category.tokens / max) * 100}%`, backgroundColor: color }}
            />
          ),
        )}
      </View>
      <View>
        {categories.map(({ category, color }) => {
          const key = category.id ?? category.name;
          const detail = contextCategoryDetail(category);
          const isOpen = expanded === key;
          const row = (
            <View className="flex-row items-center gap-2 py-2.5">
              <View className="size-2.5 rounded-full" style={{ backgroundColor: color }} />
              <Text className="min-w-0 flex-1" numberOfLines={1}>
                {category.name}
              </Text>
              <Text className="tabular-nums text-foreground-muted">
                {category.kind === "deferred"
                  ? gt`${{ tokens: formatTokens(category.tokens) }} on use`
                  : formatTokens(category.tokens)}
              </Text>
            </View>
          );
          return (
            <View key={key} className="border-b border-border">
              {detail === null ? (
                row
              ) : (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: isOpen }}
                  onPress={() => setExpanded(isOpen ? null : key)}
                  className="active:opacity-70"
                >
                  {row}
                </Pressable>
              )}
              {isOpen && detail !== null ? (
                <View className="gap-1 pb-3 ps-4">
                  <CategoryDetail detail={detail} usage={usage} onManageMcp={props.onManageMcp} />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
      <Muted>
        {usage.isAutoCompactEnabled
          ? usage.autoCompactThreshold !== undefined
            ? gt`Auto-compacts at ${{ tokens: formatTokens(usage.autoCompactThreshold) }} tokens.`
            : gt`Auto-compact is on.`
          : gt`Auto-compact is off.`}
      </Muted>
    </View>
  );
}

function DetailRow(props: {
  readonly label: string;
  readonly hint?: string | undefined;
  readonly tokens: number;
}) {
  return (
    <View className="flex-row items-center gap-2">
      <Text textRole="footnote" className="min-w-0 flex-1" numberOfLines={1}>
        {props.label}
      </Text>
      {props.hint ? <Muted>{props.hint}</Muted> : null}
      <Muted className="tabular-nums">{formatTokens(props.tokens)}</Muted>
    </View>
  );
}

function CategoryDetail(props: {
  readonly detail: NonNullable<ReturnType<typeof contextCategoryDetail>>;
  readonly usage: ProviderContextUsage;
  readonly onManageMcp: () => void;
}) {
  const { usage } = props;
  const gt = useGT();
  const empty = (
    <Muted>
      <T>Nothing listed.</T>
    </Muted>
  );
  switch (props.detail) {
    case "mcp": {
      const servers = contextUsageMcpTokensByServer(usage);
      return (
        <>
          {servers.length === 0
            ? empty
            : servers.map((server) => (
                <DetailRow
                  key={server.server}
                  label={server.server}
                  hint={gt`${plural({ count: server.tools }, { one: part`${{ count: server.tools }} tool`, other: part`${{ count: server.tools }} tools` })}`}
                  tokens={server.tokens}
                />
              ))}
          <Button label={gt`Manage MCP servers`} size="compact" onPress={props.onManageMcp} />
        </>
      );
    }
    case "memory":
      return usage.memoryFiles.length === 0
        ? empty
        : usage.memoryFiles.map((file) => (
            <DetailRow key={file.path} label={file.path} hint={file.type} tokens={file.tokens} />
          ));
    case "skills":
      return usage.skills.length === 0
        ? empty
        : usage.skills.map((skill) => (
            <DetailRow
              key={`${skill.source ?? ""}:${skill.name}`}
              label={skill.name}
              hint={skill.source}
              tokens={skill.tokens}
            />
          ));
    case "agents":
      return usage.agents.length === 0
        ? empty
        : usage.agents.map((agent) => (
            <DetailRow
              key={`${agent.source ?? ""}:${agent.name}`}
              label={agent.name}
              hint={agent.source}
              tokens={agent.tokens}
            />
          ));
  }
}

const STATUS_LABEL: Record<ProviderMcpServer["status"], string | Msg> = {
  connected: msg({ context: "MCP server status" })`Connected`,
  pending: msg({ context: "MCP server status" })`Connecting`,
  "needs-auth": msg({ context: "MCP server status" })`Needs sign-in`,
  failed: msg({ context: "MCP server status" })`Failed`,
  disabled: msg({ context: "MCP server status" })`Disabled`,
};

// Servers settle within seconds; back off so a stuck one does not keep the provider busy.
const PENDING_REFRESH_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** `/mcp`: the servers the thread's live agent session loaded. */
export function ThreadMcpServersSheet({ route }: StaticScreenProps<SessionTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const query = useEnvironmentQuery(
    providerSessionEnvironment.mcpServers({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const servers = query.data?.servers;
  const anyPending = servers?.some((server) => server.status === "pending") ?? false;
  const [pendingPolls, setPendingPolls] = useState(0);
  const { refresh, isPending } = query;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- polls the provider while a server is still connecting
  useEffect(() => {
    if (!anyPending || isPending) return;
    const delay = PENDING_REFRESH_DELAYS_MS[pendingPolls];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      setPendingPolls((count) => count + 1);
      refresh();
    }, delay);
    return () => clearTimeout(timer);
  }, [anyPending, isPending, pendingPolls, refresh]);
  const refreshNow = () => {
    setPendingPolls(0);
    refresh();
  };
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={gt`MCP servers`} onClose={() => navigation.goBack()} />
      <SheetBody>
        {query.error !== null ? (
          <Text className="text-danger-foreground">{query.error}</Text>
        ) : servers === undefined ? (
          <Muted>
            <T>Loading…</T>
          </Muted>
        ) : servers.length === 0 ? (
          <Muted>
            <T>No MCP servers are configured.</T>
          </Muted>
        ) : (
          servers.map((server) => (
            <McpServerRow
              key={server.name}
              server={server}
              target={target}
              onChanged={refreshNow}
            />
          ))
        )}
        <Button
          label={gt`Refresh`}
          size="compact"
          disabled={query.isPending}
          onPress={refreshNow}
        />
      </SheetBody>
    </View>
  );
}

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0], m: M): string {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error && error.message.length > 0
    ? error.message
    : m(msg("The provider request failed."));
}

function McpServerRow(props: {
  readonly server: ProviderMcpServer;
  readonly target: SessionTarget;
  readonly onChanged: () => void;
}) {
  const { server, target } = props;
  const gt = useGT();
  const messages = useMessages();
  const act = useAtomCommand(providerSessionEnvironment.mcpServerAction, { reportFailure: false });
  const submitCallback = useAtomCommand(providerSessionEnvironment.mcpOAuthCallback, {
    reportFailure: false,
  });
  const canChangeSignIn = useAtomValue(
    providerSessionEnvironment.mcpServerAction.permissionAtom(target.environmentId, {
      action: "authenticate",
    }),
  );
  const [busy, setBusy] = useState(false);
  const [awaitingCallback, setAwaitingCallback] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const disabled = server.status === "disabled";
  // Onicode left it out of the session, so the provider can't act on it.
  const leftOut =
    server.missingVariables !== undefined ||
    server.usedThroughCodeMode === true ||
    server.fullAccessOnly === true;

  const run = async (action: ProviderMcpServerAction) => {
    setBusy(true);
    const result = await act({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, server: server.name, action },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not update ${{ server: server.name }}`,
        failureMessage(result, messages),
      );
      return;
    }
    if (action === "authenticate" && result.value.authUrl) {
      setAwaitingCallback(true);
      void tryOpenExternalUrl(result.value.authUrl, "provider-auth");
    }
    props.onChanged();
  };

  const pasteCallback = () =>
    Dialog.prompt({
      title: gt`Finish signing in to ${{ server: server.name }}`,
      message: gt`After you approve access, the browser opens a page that fails to load. Copy that page's address and paste it here.`,
      placeholder: "http://localhost:…/callback?code=…",
      initialValue: "",
      confirmText: gt`Submit`,
      onConfirm: (value) => {
        const callbackUrl = value.trim();
        if (callbackUrl.length === 0) return;
        setBusy(true);
        void submitCallback({
          environmentId: target.environmentId,
          input: { threadId: target.threadId, server: server.name, callbackUrl },
        }).then((result) => {
          setBusy(false);
          if (result._tag === "Failure") {
            Dialog.alert(
              gt`Could not finish signing in to ${{ server: server.name }}`,
              failureMessage(result, messages),
            );
            return;
          }
          setAwaitingCallback(false);
          props.onChanged();
        });
      },
    });

  return (
    <View className="gap-2 rounded-xl border border-border p-3">
      <View className="flex-row items-center gap-2">
        <View className="min-w-0 flex-1">
          <Text className="font-oni-medium" numberOfLines={1}>
            {server.name}
          </Text>
          <Muted>
            {[
              messages(STATUS_LABEL[server.status]),
              server.usedThroughCodeMode ? gt`Used through code mode` : server.scope,
              server.transport,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Muted>
        </View>
        {leftOut ? null : (
          <ThemedSwitch
            accessibilityLabel={
              disabled
                ? gt`Enable ${{ server: server.name }}`
                : gt`Disable ${{ server: server.name }}`
            }
            value={!disabled}
            disabled={busy}
            onValueChange={(enabled) => void run(enabled ? "enable" : "disable")}
          />
        )}
      </View>
      {server.fullAccessOnly === true ? (
        <Muted>
          {gt`It runs a file in this project, which can change without the entry changing, so only Full access threads start it.`}
        </Muted>
      ) : server.missingVariables !== undefined || server.error ? (
        <Text className="text-sm text-danger-foreground">
          {server.missingVariables === undefined
            ? server.error
            : gt`Not started: set ${{ variables: server.missingVariables.join(", ") }} where Onicode runs.`}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        {!disabled && !leftOut ? (
          <Button
            label={gt`Reconnect`}
            size="compact"
            disabled={busy}
            onPress={() => void run("reconnect")}
          />
        ) : null}
        {!disabled && !leftOut && canChangeSignIn && mcpServerCanAuthenticate(server) ? (
          server.status === "connected" ? (
            <Button
              label={gt`Sign out`}
              size="compact"
              tone="text"
              disabled={busy}
              onPress={() => void run("clear-auth")}
            />
          ) : (
            <Button
              label={gt`Sign in`}
              size="compact"
              disabled={busy}
              onPress={() => void run("authenticate")}
            />
          )
        ) : null}
        {server.allowedInThread ? (
          <View className="flex-row items-center gap-2">
            <Muted>{gt`Allowed in this thread`}</Muted>
            <Button
              label={gt`Revoke`}
              accessibilityLabel={gt`Revoke ${{ server: server.name }} in this thread`}
              size="compact"
              tone="text"
              disabled={busy}
              onPress={() => void run("revoke-thread-allow")}
            />
          </View>
        ) : null}
        {awaitingCallback ? (
          <Button
            label={gt`Paste sign-in address`}
            size="compact"
            tone="text"
            disabled={busy}
            onPress={pasteCallback}
          />
        ) : null}
      </View>
      {server.tools.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: showTools }}
          onPress={() => setShowTools((value) => !value)}
          className="active:opacity-70"
        >
          <Muted>
            {showTools
              ? gt`${plural({ count: server.tools.length }, { one: part`Hide ${{ count: server.tools.length }} tool`, other: part`Hide ${{ count: server.tools.length }} tools` })}`
              : gt`${plural({ count: server.tools.length }, { one: part`Show ${{ count: server.tools.length }} tool`, other: part`Show ${{ count: server.tools.length }} tools` })}`}
          </Muted>
        </Pressable>
      ) : null}
      {showTools
        ? server.tools.map((tool) => (
            <View key={tool.name}>
              <Text textRole="footnote" className="font-mono">
                {tool.name}
              </Text>
              {tool.description ? <Muted>{tool.description}</Muted> : null}
            </View>
          ))
        : null}
    </View>
  );
}
