import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { type ReactNode, use, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Platform, View } from "react-native";
import { part, plural, useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast } from "../../components/ui/Toast";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { FabTopContext } from "./FabScrollContext";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
} from "./thread-undo-notice";

export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onClearanceChange?: (clearance: number) => void;
  /** Shown in place of the undo toast while selecting threads. */
  readonly selectionBar?: ReactNode;
}) {
  const gt = useGT();
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const notice = useThreadUndoNotice();
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const rootMetrics = useNativeLayoutMetrics();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const deviceType = useDeviceType();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const fabTop = use(FabTopContext);
  const horizontalInsets =
    Platform.OS === "ios"
      ? deviceType === "phone"
        ? { left: 29, right: 23 }
        : { left: 20, right: 20 }
      : { left: 12, right: 12 };
  // The Duo's native tab pill extends above the 48-point toolbar reservation.
  const workspacePadding =
    useDuoBottomBarInset() === undefined
      ? deviceType === "phone" && keyboardHeight === 0
        ? 32
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  const hasSelectionBar = props.selectionBar !== undefined && props.selectionBar !== null;
  if (!props.visible || (!hasSelectionBar && notice === null)) return null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    threadsTab?.searchMode === "resting";
  const bottom =
    Platform.OS === "ios"
      ? foldedResting
        ? // Sit level with the rail's tab pill, which floats inside the bottom safe area.
          Math.max(
            rootMetrics.bottomBarInset ?? rootMetrics.safeArea.bottom + 8,
            keyboardHeight + 8,
          )
        : rootMetrics?.hasHinge && rootMetrics.verticalBarEdge !== "none"
          ? // The column's safe area already includes UIKit's search toolbar in this posture.
            workspaceSearchBottomClearance({
              bottomInset: rootMetrics.safeArea.bottom,
              bottomBarInset: rootMetrics.bottomBarInset,
              keyboardHeight,
            }) -
            16 +
            8
          : Math.max(
              insets.bottom,
              columnMetrics?.safeArea.bottom ?? 0,
              (workspace?.bottomClearance ?? 0) - workspacePadding,
            ) + 8
      : Math.max(
          Math.max(insets.bottom, fabTop ?? 0) + 12,
          // The floating bar hides while the keyboard is up; the FAB it holds reports fabTop.
          floatingTabsEnabled && keyboardHeight === 0 ? (workspace?.bottomClearance ?? 0) : 0,
        );
  const noticeCount = notice?.count ?? 1;
  const undoMessage =
    notice === null
      ? ""
      : noticeCount > 1
        ? notice.action === "Settled"
          ? gt`${plural(
              { count: noticeCount },
              {
                one: part`Settled ${{ count: noticeCount }} thread`,
                other: part`Settled ${{ count: noticeCount }} threads`,
              },
            )}`
          : notice.action === "Snoozed"
            ? gt`${plural(
                { count: noticeCount },
                {
                  one: part`Snoozed ${{ count: noticeCount }} thread`,
                  other: part`Snoozed ${{ count: noticeCount }} threads`,
                },
              )}`
            : gt`${plural(
                { count: noticeCount },
                {
                  one: part`Unpinned ${{ count: noticeCount }} thread`,
                  other: part`Unpinned ${{ count: noticeCount }} threads`,
                },
              )}`
        : notice.action === "Settled"
          ? gt`Settled thread`
          : notice.action === "Snoozed"
            ? gt`Snoozed thread`
            : gt`Unpinned thread`;
  return (
    <View
      key={hasSelectionBar ? "selection-bar" : instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // Also fires when the slot moves, such as above the keyboard, so the clearance follows it.
      onLayout={(event) => {
        if (!hasSelectionBar) return;
        const height = event.nativeEvent.layout.height;
        props.onClearanceChange?.(height > 0 ? bottom + height + 8 : 0);
      }}
    >
      {hasSelectionBar ? (
        props.selectionBar
      ) : notice !== null ? (
        <Toast
          message={undoMessage}
          action={{
            label: gt`Undo`,
            onPress: () => {
              void notice.undo();
            },
          }}
          dismissMode="swipe"
          onDismiss={() => {
            // A newer action can replace the notice while the swipe is animating out.
            if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
          }}
        />
      ) : null}
    </View>
  );
}
