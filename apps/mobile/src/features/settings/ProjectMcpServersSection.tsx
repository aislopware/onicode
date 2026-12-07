import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type { EnvironmentProject } from "@onicode/client-runtime/state/shell";
import type { RepositoryMcpServer } from "@onicode/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

/**
 * The servers a checkout's `.mcp.json` names. Onicode starts none until the user trusts it, and
 * keeps the trusted copy when the file changes until the user reviews the change.
 */
export function ProjectMcpServersSection(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { presentation } = useEnvironmentPresentation(props.member.environmentId);
  const canTrust = useAtomValue(
    serverEnvironment.trustRepositoryMcpServer.permissionAtom(props.member.environmentId),
  );
  // Reading the file needs the same permission, and a server that answers it.
  const supported =
    presentation?.serverConfig?.environment.capabilities.repositoryMcpServers === true;
  return canTrust && supported ? <RepositoryMcpServers {...props} /> : null;
}

function RepositoryMcpServers(props: {
  readonly member: EnvironmentProject;
  readonly title: string;
}) {
  const { member } = props;
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.repositoryMcpServers({
      environmentId: member.environmentId,
      input: { projectId: member.id },
    }),
  );
  const trust = useAtomCommand(serverEnvironment.trustRepositoryMcpServer, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  if (query.data === null || !query.data.found) {
    return query.error === null ? null : (
      <SettingsSection title={props.title} footer={query.error}>
        <View className="gap-3 p-4">
          <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
            <T>Couldn't read the repository's .mcp.json</T>
          </Text>
          <Button label={gt`Try again`} tone="secondary" onPress={query.refresh} />
        </View>
      </SettingsSection>
    );
  }

  const send = async (server: RepositoryMcpServer, sha256: string | null) => {
    setBusy(true);
    const result = await trust({
      environmentId: member.environmentId,
      input: { projectId: member.id, name: server.name, sha256 },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        Dialog.alert(
          sha256 === null
            ? gt`Couldn't stop trusting ${{ server: server.name }}`
            : gt`Couldn't trust ${{ server: server.name }}`,
          error instanceof Error ? error.message : gt`An error occurred.`,
        );
      }
      query.refresh();
    }
  };

  const review = (server: RepositoryMcpServer) =>
    Dialog.confirm({
      title:
        server.state === "changed"
          ? gt`Trust the new ${{ server: server.name }}?`
          : gt`Trust ${{ server: server.name }}?`,
      message: [
        server.summary,
        server.trustedSummary === undefined
          ? undefined
          : gt`Trusted until now: ${{ command: server.trustedSummary }}`,
        server.variables.length === 0
          ? undefined
          : gt`Sets ${{ variables: server.variables.join(", ") }}.`,
        server.runsWorkspaceFile
          ? gt`It runs a file in this project, which can change without the entry changing, so only Full access threads start it.`
          : undefined,
        server.replaces === "environment"
          ? gt`It replaces the environment's server of that name in this project.`
          : server.replaces === "project"
            ? gt`It replaces this project's own server of that name.`
            : undefined,
        gt`Agents in this project can start it as the file has it now. Onicode keeps this copy and asks again if the file changes.`,
      ]
        .filter((line) => line !== undefined)
        .join("\n\n"),
      confirmText: gt({ context: "verb, trusts an MCP server" })`Trust`,
      onConfirm: () => void send(server, server.sha256),
    });

  const untrust = (server: RepositoryMcpServer) =>
    Dialog.confirm({
      title: gt`Stop trusting ${{ server: server.name }}?`,
      message: gt`Agents in this project stop getting it. The repository's file is not touched.`,
      confirmText: gt`Stop trusting`,
      destructive: true,
      onConfirm: () => void send(server, null),
    });

  const status = (server: RepositoryMcpServer) => {
    if (server.unsupported === "sse") return gt`Uses SSE, which Onicode doesn't support.`;
    if (server.unsupported === "invalid") return gt`Onicode can't read this entry.`;
    switch (server.state) {
      case "suggested":
        return gt`Not trusted, so no agent gets it.`;
      case "changed":
        return gt`Changed in the repository since you trusted it.`;
      case "trusted":
        return server.runsWorkspaceFile
          ? gt`Trusted. Only Full access threads start it.`
          : gt`Trusted. Every agent in this project gets it.`;
    }
  };

  return (
    <SettingsSection
      title={props.title}
      footer={gt`Servers this project's .mcp.json names. Onicode starts none of them until you trust it, and asks again when the file changes.`}
    >
      {query.data.servers.map((server) => {
        // A pinned copy keeps running whatever the file now says, so it can always be untrusted.
        const actions = [
          ...(server.state === "trusted" || server.unsupported !== undefined
            ? []
            : [
                {
                  label:
                    server.state === "changed"
                      ? gt({ context: "verb, reviews a changed MCP server" })`Review`
                      : gt({ context: "verb, trusts an MCP server" })`Trust`,
                  a11y:
                    server.state === "changed"
                      ? gt`Review the change to ${{ server: server.name }}`
                      : gt`Trust ${{ server: server.name }}`,
                  onPress: () => review(server),
                  danger: false,
                },
              ]),
          ...(server.state === "suggested"
            ? []
            : [
                {
                  label: gt`Stop trusting`,
                  a11y: gt`Stop trusting ${{ server: server.name }}`,
                  onPress: () => untrust(server),
                  danger: true,
                },
              ]),
        ];
        return (
          <ListRowLayout
            key={server.name}
            icon="server.rack"
            label={server.name}
            description={server.summary}
            meta={
              <Text
                textRole="footnote"
                className={
                  server.state === "changed" ? "text-warning-foreground" : "text-foreground-muted"
                }
              >
                {status(server)}
              </Text>
            }
            accessory={
              actions.length === 0 ? undefined : (
                <View className="flex-row gap-1.5">
                  {actions.map((action) => (
                    <Pressable
                      key={action.a11y}
                      accessibilityRole="button"
                      accessibilityLabel={action.a11y}
                      disabled={busy}
                      onPress={action.onPress}
                      className="rounded-full border border-border bg-card px-3 py-1.5 disabled:opacity-40"
                    >
                      <Text
                        className={
                          action.danger
                            ? "font-oni-medium text-xs text-danger-foreground"
                            : "font-oni-medium text-xs text-foreground"
                        }
                      >
                        {action.label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              )
            }
          />
        );
      })}
      {query.data.servers.length === 0 ? (
        <Text textRole="footnote" className="px-4 py-3 text-foreground-muted">
          <T>The repository's .mcp.json names none Onicode can read.</T>
        </Text>
      ) : null}
    </SettingsSection>
  );
}
