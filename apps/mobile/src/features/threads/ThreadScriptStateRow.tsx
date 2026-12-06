import { formatBytes } from "@onicode/client-runtime/byteSize";
import type { ScopedThreadRef } from "@onicode/contracts";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { scriptStateEnvironment, useOffersScriptState } from "../../state/scriptState";

/** What the thread's scripts saved and the servers they may call unasked, as desktop's Thread details shows it. */
export function ThreadScriptStateRow(props: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const navigation = useNavigation();
  const supported = useOffersScriptState(props.threadRef.environmentId);
  const { data } = useEnvironmentQuery(
    supported
      ? scriptStateEnvironment.read({
          environmentId: props.threadRef.environmentId,
          input: { threadId: props.threadRef.threadId },
        })
      : null,
  );
  if (data === null) return null;
  const names = [...data.values, ...data.declarations].map((entry) => entry.name);
  const allowed = data.allowedServers ?? [];
  if (names.length === 0 && data.packages.length === 0 && allowed.length === 0) return null;
  const summary = [
    names.join(", "),
    allowed.length === 0 ? "" : gt`Allows ${{ servers: allowed.join(", ") }}`,
  ]
    .filter((part) => part !== "")
    .join(" · ");
  return (
    <View className={Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen"}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Script state: ${{ summary }}`}
        className="flex-row items-center gap-2 py-2 pr-4 pl-4 active:opacity-70"
        onPress={() => navigation.navigate("ThreadScriptState", props.threadRef)}
      >
        <SymbolView
          name="chevron.left.forwardslash.chevron.right"
          size={12}
          tintColorClassName="accent-foreground-muted"
        />
        <Text className="text-xs text-foreground-muted">{gt`Script state`}</Text>
        <Text className="min-w-0 flex-1 text-xs text-foreground" numberOfLines={1}>
          {summary}
        </Text>
        <Text className="text-xs tabular-nums text-foreground-muted">
          {formatBytes(data.totalBytes, locale, resolve)}
        </Text>
        <SymbolView name="chevron.right" size={12} tintColorClassName="accent-icon-subtle" />
      </Pressable>
    </View>
  );
}
