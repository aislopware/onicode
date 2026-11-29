import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@onicode/contracts";
import type { EnvironmentThreadShell } from "@onicode/client-runtime/state/shell";
import { useNavigation, useRoute } from "@react-navigation/native";
import { T, useGT } from "gt-react-native";
import { Fragment } from "react";
import { Platform, Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { useSideChats } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { useConfirmDeleteSideChat } from "../home/useThreadListActions";
import type { ThreadInspectorTarget } from "./thread-inspector-navigation";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

/**
 * The thread's side chats. Each opens as a normal thread, so its approvals and questions can be
 * answered from the phone; a long press deletes one.
 */
export function ThreadSideChatsRow(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const sideChats = useSideChats({ environmentId: props.environmentId, threadId: props.threadId });
  if (sideChats.length === 0) return null;
  return <SideChats environmentId={props.environmentId} sideChats={sideChats} />;
}

function SideChats(props: {
  readonly environmentId: EnvironmentId;
  readonly sideChats: ReadonlyArray<EnvironmentThreadShell>;
}) {
  const openLinkedThread = useOpenLinkedThread();
  const canOperate = useEnvironmentScope(props.environmentId, AuthOrchestrationOperateScope);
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
        "flex-row items-center gap-2 py-2 pl-4",
        Platform.OS === "android" ? "bg-thread-canvas" : "bg-screen",
      )}
    >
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
          {props.sideChats.map((sideChat) => {
            const needs =
              sideChat.hasPendingApprovals || sideChat.pendingSubagentRequest === "approval"
                ? "approval"
                : sideChat.hasPendingUserInput || sideChat.pendingSubagentRequest
                  ? "input"
                  : null;
            const chip = (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  needs === null
                    ? gt("Open side chat {title}", { title: sideChat.title })
                    : needs === "approval"
                      ? gt("Open side chat {title}, needs approval", { title: sideChat.title })
                      : gt("Open side chat {title}, needs input", { title: sideChat.title })
                }
                className="max-w-48 flex-row items-center gap-1.5 rounded-full bg-subtle px-2.5 py-1"
                accessibilityActions={
                  canOperate ? [{ name: "delete", label: gt("Delete side chat") }] : undefined
                }
                onAccessibilityAction={({ nativeEvent }) => {
                  if (canOperate && nativeEvent.actionName === "delete") {
                    confirmDeleteSideChat(sideChat);
                  }
                }}
                onPress={() =>
                  openLinkedThread({ environmentId: props.environmentId, threadId: sideChat.id })
                }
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
                    title: gt("Delete side chat"),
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
