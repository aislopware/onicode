import { AuthOrchestrationOperateScope } from "@onicode/contracts";
import { resolveThreadRequest } from "@onicode/client-runtime/state/thread-status";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import { useNavigation, useRoute } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { Fragment } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useEnvironmentScope } from "../../state/session";
import { useConfirmDeleteSideChat } from "../home/useThreadListActions";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/**
 * The thread's side chats. Each opens as a normal thread, so its approvals and questions can be
 * answered from the phone; a long press deletes one.
 */
export function ThreadSideChatsRow(props: {
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
  readonly onClose?: () => void;
}) {
  const { sideChats } = props;
  const openLinkedThread = useOpenLinkedThread();
  const canOperate = useEnvironmentScope(
    sideChats[0]?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const navigation = useNavigation();
  const routeKey = useRoute().key;
  const confirmDeleteSideChat = useConfirmDeleteSideChat((sideChat) => {
    // A side chat open in the inspector column closes with it, as the desktop pane does.
    const params = navigation.getState()?.routes.find((route) => route.key === routeKey)?.params;
    const inspector =
      params !== undefined && "inspector" in params
        ? (params.inspector as ThreadInspectorTarget | undefined)
        : undefined;
    if (
      inspector?.type === "thread" &&
      inspector.environmentId === sideChat.environmentId &&
      inspector.threadId === sideChat.id
    ) {
      navigation.setParams({ inspector: undefined });
    }
  });
  const gt = useGT();
  return (
    <View
      className={cn(
        "flex-row items-center gap-2 bg-thread-canvas",
        props.onClose ? "pl-1" : "py-2 pl-4",
      )}
    >
      {props.onClose ? (
        <Pressable
          accessibilityLabel={gt`Close`}
          accessibilityRole="button"
          className="size-10 items-center justify-center active:opacity-70"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={12} tintColorClassName="accent-foreground-muted" />
        </Pressable>
      ) : null}
      <SymbolView
        name="bubble.left.and.bubble.right"
        size={12}
        tintColorClassName="accent-foreground-muted"
      />
      <Text className="text-xs text-foreground-muted">
        <T>Side chats</T>
      </Text>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} className="flex-1">
        <View className="flex-row gap-1 pr-4">
          {sideChats.map((sideChat) => {
            const needs = resolveThreadRequest(sideChat);
            const chip = (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  needs === null
                    ? gt`Open side chat ${{ title: sideChat.title }}`
                    : needs === "approval"
                      ? gt`Open side chat ${{ title: sideChat.title }}, needs approval`
                      : gt`Open side chat ${{ title: sideChat.title }}, needs input`
                }
                className="max-w-48 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
                accessibilityActions={
                  canOperate ? [{ name: "delete", label: gt`Delete side chat` }] : undefined
                }
                onAccessibilityAction={({ nativeEvent }) => {
                  if (canOperate && nativeEvent.actionName === "delete") {
                    confirmDeleteSideChat(sideChat);
                  }
                }}
                onPress={() => {
                  props.onClose?.();
                  openLinkedThread({
                    environmentId: sideChat.environmentId,
                    threadId: sideChat.id,
                  });
                }}
              >
                {needs === null ? null : (
                  <View
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full",
                      needs === "approval" ? "bg-warning-foreground" : "bg-adaptive-indigo-600-300",
                    )}
                  />
                )}
                <Text className="shrink text-xs text-foreground" numberOfLines={1}>
                  {sideChat.title}
                </Text>
              </Pressable>
            );
            return canOperate ? (
              <Menu
                key={sideChat.id}
                shouldOpenOnLongPress
                title={sideChat.title}
                actions={[
                  {
                    id: "delete",
                    title: gt`Delete side chat`,
                    image: "trash",
                    attributes: { destructive: true },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "delete") confirmDeleteSideChat(sideChat);
                }}
              >
                {chip}
              </Menu>
            ) : (
              <Fragment key={sideChat.id}>{chip}</Fragment>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}
