import { useAtomValue } from "@effect/atom-react";
import { formatBytes } from "@onicode/client-runtime/byteSize";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { scriptStateEnvironment } from "../../state/scriptState";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { clearThreadScriptState } from "./clearThreadScriptState";
import { Muted, SheetBody } from "./ProviderSessionSheets";

type ScriptStateTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** What the thread's scripts saved and the MCP servers they may call unasked, with the ways out. */
export function ThreadScriptStateSheet({ route }: StaticScreenProps<ScriptStateTarget>) {
  const target = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const query = useEnvironmentQuery(
    scriptStateEnvironment.read({
      environmentId: target.environmentId,
      input: { threadId: target.threadId },
    }),
  );
  const canClear = useAtomValue(scriptStateEnvironment.clear.permissionAtom(target.environmentId));
  const data = query.data;
  const saved =
    data !== null &&
    (data.values.length > 0 || data.declarations.length > 0 || data.packages.length > 0);
  const allowed = data?.allowedServers ?? [];
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader
        title={
          data === null
            ? gt`Script state`
            : gt`Script state · ${{ size: formatBytes(data.totalBytes, locale, resolve) }}`
        }
        onClose={() => navigation.goBack()}
      />
      <SheetBody>
        {query.error !== null ? (
          <Text className="text-danger-foreground">{query.error}</Text>
        ) : data === null ? (
          <Muted>
            <T>Loading…</T>
          </Muted>
        ) : !saved && allowed.length === 0 ? (
          <Muted>
            <T>Scripts in this thread have saved nothing.</T>
          </Muted>
        ) : (
          <>
            {data.values.map((value) => (
              <View key={`value:${value.name}`} className="flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 font-mono text-sm text-foreground"
                  numberOfLines={1}
                >
                  {value.name}
                </Text>
                <Muted>
                  {[
                    value.pinned ? gt`Pinned` : null,
                    `${value.type} · ${formatBytes(value.size, locale, resolve)}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Muted>
              </View>
            ))}
            {data.declarations.map((declaration) => (
              <View key={`declaration:${declaration.name}`} className="flex-row items-center gap-2">
                <Text
                  className="min-w-0 flex-1 font-mono text-sm text-foreground"
                  numberOfLines={1}
                >
                  {declaration.name}
                </Text>
                <Muted>
                  <T context="a saved function or class a script declared">declaration</T>
                </Muted>
              </View>
            ))}
            {data.packages.length > 0 ? (
              <Muted>
                {gt`npm: ${{ packages: data.packages.map((entry) => `${entry.name}@${entry.version}`).join(", ") }}`}
              </Muted>
            ) : null}
            {allowed.map((server) => (
              <AllowedServerRow key={`server:${server}`} server={server} target={target} />
            ))}
          </>
        )}
        {saved ? (
          <Button
            label={gt`Clear script state…`}
            size="compact"
            tone="danger"
            disabled={!canClear}
            onPress={() => clearThreadScriptState(target)}
          />
        ) : null}
      </SheetBody>
    </View>
  );
}

function AllowedServerRow(props: { readonly server: string; readonly target: ScriptStateTarget }) {
  const { server, target } = props;
  const gt = useGT();
  const revoke = useAtomCommand(scriptStateEnvironment.revokeServerAllow, {
    reportFailure: false,
  });
  const canRevoke = useAtomValue(
    scriptStateEnvironment.revokeServerAllow.permissionAtom(target.environmentId, {
      action: "revoke-thread-allow",
    }),
  );
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const result = await revoke({
      environmentId: target.environmentId,
      input: { threadId: target.threadId, server, action: "revoke-thread-allow" },
    });
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt`Could not update ${{ server }}`,
      failure instanceof Error ? failure.message : undefined,
    );
  };
  return (
    <View className="flex-row items-center gap-2">
      <View className="min-w-0 flex-1">
        <Text className="font-mono text-sm text-foreground" numberOfLines={1}>
          {server}
        </Text>
        <Muted>{gt`Allowed in this thread`}</Muted>
      </View>
      <Button
        label={gt`Revoke`}
        accessibilityLabel={gt`Revoke ${{ server }} in this thread`}
        size="compact"
        tone="text"
        disabled={busy || !canRevoke}
        onPress={() => void run()}
      />
    </View>
  );
}
