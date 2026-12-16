import { installAgentAwareness } from "./features/agent-awareness/agentAwareness";
import { setAndroidNotificationStrings } from "./features/agent-awareness/androidNotifications";
import { androidNotificationStrings } from "./features/agent-awareness/androidNotificationStrings";
import { installCrashReporting } from "./features/diagnostics/crash-reporting-startup";
import { ShakeToReport } from "./features/diagnostics/ShakeToReport";
import {
  installAgentNotificationNavigation,
  isThreadNotificationStale,
  setAgentNotificationPathname,
} from "./features/agent-awareness/notificationNavigation";
import { installPermissionUpdateNotice } from "./features/connection/permissionUpdateNotice";
import { installComposerAttachmentUploads } from "./state/composer-attachment-uploads";
import { installThreadOutboxDelivery } from "./state/threadOutboxDelivery";
import * as Linking from "expo-linking";
import * as SplashScreen from "expo-splash-screen";
import { requireNativeModule } from "expo";
import { useLocale } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { AppState, Platform, StatusBar } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { useReducedMotion } from "react-native-reanimated";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  CommonActions,
  createPathConfigForStaticNavigation,
  createStaticNavigation,
  getActionFromState,
  getStateFromPath,
  type NavigationAction,
  type NavigationState,
} from "@react-navigation/native";
import { pipe } from "effect/Function";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { ProjectChipIconRasterizer } from "./native/ProjectChipIconImages";
import { ThreadArrangementHost } from "./features/threads/ThreadArrangementSheet";
import { AgentSignInHost } from "./features/agent-access/AgentSignInHost";
import { LAUNCH_SPLASH_SUPPORTED, LaunchSplash } from "./components/LaunchSplash";
import * as Dialog from "./components/ui/Dialog";
import { prepareNativeShowcaseCapture } from "./features/showcase/nativeShowcaseScene";
import { installShowcaseCapture } from "./features/showcase/ShowcaseCaptureCoordinator";
import {
  presentPendingIncomingShare,
  pruneIncomingShareImports,
  startIncomingShareInbox,
} from "./features/sharing/IncomingShareProvider";
import {
  installAppShortcuts,
  republishAppShortcuts,
  recordAppShortcutNavigationState,
} from "./features/shortcuts/appShortcutsRuntime";
import {
  AppearancePreferencesProvider,
  installAppearanceRuntime,
  useAppearancePreferences,
} from "./features/settings/appearance/AppearancePreferencesProvider";
import type { EnvironmentId, ThreadId } from "@onicode/contracts";
import { installAgentThreadRowLayout } from "./features/threads/agentThreadRowLayout";
import { RootStack, rootPathnameFromState, workspaceLocationFromState } from "./Stack";
import { I18nProvider, useSettledLocale } from "./i18n/I18nProvider";
import { DEFAULT_LOCALE } from "./i18n/locales";
import { appAtomRegistry } from "./state/atom-registry";
import { environmentCatalog } from "./connection/catalog";
import { subscribeComposerDraftModelReconciliation } from "./state/use-composer-drafts";
import {
  environmentThreadShells,
  foregroundReturnsAtom,
  threadEnvironment,
  unconfirmedEnvironmentAtom,
} from "./state/threads";
import { environmentShell, shellCachesReadAtom } from "./state/shell";
import { OverlayPortalHost } from "./components/ui/OverlayPortal";
import {
  consumeInitialAppURL,
  fileLinkPath,
  restoreDraftLinkState,
  rootLinkResetAction,
  shouldHandleAppLink,
} from "./lib/appLinking";
import { consumeAndroidLaunchIntent } from "./native/androidLaunchIntent";
import { takeScheduledTaskNewLink } from "./features/settings/scheduled-task-editor-state";
import {
  pairingFormLinkAction,
  startDevAutoConnect,
  takeDevConnectionRemoveLink,
  withoutPairingTarget,
} from "./features/connection/devAutoConnect";
import { pairingFormLinkPath } from "./features/connection/pairing";
import {
  resolvePendingNewTaskPromptLink,
  takeNewTaskPromptLink,
} from "./features/prompt-links/newTaskPromptLink";
import {
  resolvePendingThreadPromptLink,
  takeThreadPromptLink,
} from "./features/prompt-links/threadPromptLink";
import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "./lib/foundation-fast-refresh";
import { useMobileNavigationTheme } from "./lib/useMobileNavigationTheme";
import { installUiRuntimeMemoryWarningGc } from "./lib/useUiRuntimeMemoryWarningGc";
import { SubscriptionUsageCoordinator } from "./widgets/SubscriptionUsageCoordinator";
import { ProfileClientPrefsSyncCoordinator } from "./state/profileClientPrefsSync";
import { installSubscriptionUsageRefresh } from "./widgets/useSubscriptionUsage";
import { GlobalVoiceInputControl } from "./features/voice-input/GlobalVoiceInputControl";
import {
  launchSplashHomeRowsPending,
  settleLaunchSplashHomeRows,
  splashCanHide,
  useLaunchSplashHomeRowsPending,
} from "./features/home/home-launch-splash";
import {
  restoreSettingsLinkState,
  settingsLinkAction,
} from "./features/settings/settings-navigation";
import {
  hydrateWorkspaceSelections,
  launchWorkspaceURL,
  markWorkspaceThreadReopened,
  recordWorkspaceSelections,
  settingsLinkPage,
} from "./features/layout/workspace/workspace-selection-store";
import {
  prepareWorkspaceDetailLink,
  workspaceDetailLinkAction,
  workspaceDetailOfLinkState,
} from "./features/layout/workspace/workspace-detail-selection";
import { startOpeningDetail } from "./features/layout/workspace/useSelectWorkspaceDetail";
import { NativeLayoutMetricsProvider } from "./native/native-layout-metrics";
import {
  markCrashReportingAppLoaded,
  registerCrashReportingNavigation,
  replayScrollPauseTouchHandlers,
} from "./lib/crash-reporting";
import {
  attachRootNavigation,
  flushRootNavigationQueue,
  linkToRootPath,
  rootNavigationRef,
} from "./lib/rootNavigation";
import { pruneNewTaskFlowStates } from "./features/threads/new-task-flow-state";
import { pruneNewTaskBranchCheckouts } from "./features/threads/NewTaskDraftRouteScreen";
import { installAppUpdateChecks } from "./features/updates/app-updates";
import {
  installServerVersionMismatchUpdateWatcher,
  installStoreUpdateChecks,
} from "./features/updates/store-update";
import { perfProbe } from "./features/development/perf-probe-hooks";

import "../global.css";

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  prepareNativeShowcaseCapture();
}

void hydrateWorkspaceSelections();

const linkingConfig = {
  initialRouteName: "Home",
  screens: createPathConfigForStaticNavigation(RootStack, { initialRouteName: "Home" }) ?? {},
} as const;

function getAppStateFromPath(path: string, options: Parameters<typeof getStateFromPath>[1]) {
  // No navigation: React Navigation ignores a link that parses to no state.
  if (takeDevConnectionRemoveLink(path)) return undefined;
  return pipe(
    getStateFromPath(fileLinkPath(pairingFormLinkPath(path)), options),
    (state) => restoreDraftLinkState(state, path),
    (state) => restoreSettingsLinkState(state, settingsLinkPage()),
    takeThreadPromptLink,
    takeNewTaskPromptLink,
    withoutPairingTarget,
    startDevAutoConnect,
    takeScheduledTaskNewLink,
  );
}

function defaultLinkAction(
  state: Parameters<typeof getActionFromState>[0],
  options: Parameters<typeof getActionFromState>[1],
  current: NavigationState | undefined,
): ReturnType<typeof getActionFromState> {
  const action = getActionFromState(state, options);
  return action?.type === "RESET" ? (rootLinkResetAction(state, current) ?? action) : action;
}

const appLinking = {
  prefixes: [Linking.createURL("/"), "onicode://", "onicode-dev://", "onicode-preview://"],
  config: { initialRouteName: "Home" },
  filter: shouldHandleAppLink,
  getInitialURL: async () =>
    (await consumeInitialAppURL({
      getInitialURL: () => Linking.getInitialURL(),
      clearInitialURL: () => Linking.clearInitialURL(),
      consumeNativeLaunchIntent: () => consumeAndroidLaunchIntent("url"),
      isAndroid: Platform.OS === "android",
    })) ?? (await launchWorkspaceURL()),
  getActionFromState: (
    state: Parameters<typeof getActionFromState>[0],
    options: Parameters<typeof getActionFromState>[1],
  ): ReturnType<typeof getActionFromState> => {
    const current = rootNavigationRef.isReady() ? rootNavigationRef.getRootState() : undefined;
    const selection = workspaceDetailLinkAction(state);
    const special = pairingFormLinkAction(state, current) ?? settingsLinkAction(state, current);
    const action =
      // Our router handles the selection; React Navigation's type only lists its own actions.
      (selection as ReturnType<typeof getActionFromState>) ??
      special ??
      defaultLinkAction(state, options, current);
    const detail =
      selection?.payload.detail ?? (special ? undefined : workspaceDetailOfLinkState(state));
    if (detail) {
      if (!prepareWorkspaceDetailLink(detail)) {
        // Cold start before AdaptiveWorkspaceLayout mounts: clear reopened marker and preload thread.
        if (detail.name === "Thread") markWorkspaceThreadReopened(undefined);
        startOpeningDetail(detail);
      }
    }
    return action;
  },
  getStateFromPath: getAppStateFromPath,
};

function appLinkAction(href: string): NavigationAction {
  const state = getAppStateFromPath(href, linkingConfig);
  if (!state) throw new Error(`Failed to parse the href to a navigation state (${href}).`);
  return appLinking.getActionFromState(state, linkingConfig) ?? CommonActions.reset(state);
}

function linkToAppPath(href: string): void {
  linkToRootPath(href, appLinkAction);
}

const Navigation = createStaticNavigation(RootStack);

function handleNavigationStateChange(state: NavigationState | undefined): void {
  recordWorkspaceSelections(state);
  presentPendingIncomingShare();
  resolvePendingNewTaskPromptLink(state);
  resolvePendingThreadPromptLink(state);
  if (!state) return;
  // A launch that opens another route has no Home rows for the splash to wait for.
  if (state.routes[state.index]?.name !== "Home") settleLaunchSplashHomeRows();
  setAgentNotificationPathname(workspaceLocationFromState(state).pathname);
  recordAppShortcutNavigationState(state);
  pruneNewTaskFlowStates(state);
  pruneNewTaskBranchCheckouts(state);
  pruneIncomingShareImports(state);
}

function handleNavigationReady(): void {
  registerCrashReportingNavigation(rootNavigationRef);
  handleNavigationStateChange(rootNavigationRef.getRootState());
  flushRootNavigationQueue();
}

declare const module: { readonly hot?: FoundationHotModule } | undefined;

/** Counts returns from the background, not Control Center or the app switcher. */
function installForegroundReturns(): () => void {
  let backgrounded = AppState.currentState === "background";
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") backgrounded = true;
    if (state !== "active" || !backgrounded) return;
    backgrounded = false;
    appAtomRegistry.update(foregroundReturnsAtom, (count) => count + 1);
  });
  return () => subscription.remove();
}

const MISSING_THREAD_STALE_GRACE_MS = 30_000;

const appServiceDisposers = [
  installCrashReporting(),
  installUiRuntimeMemoryWarningGc(),
  installForegroundReturns(),
  subscribeComposerDraftModelReconciliation({
    registry: appAtomRegistry,
    threadShellAtom: environmentThreadShells.threadShellAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    shellStateAtom: environmentShell.stateAtom,
    pendingThreadIdsAtom: threadEnvironment.pendingThreadIdsAtom,
  }),
  installAppearanceRuntime(),
  installAgentThreadRowLayout(),
  installSubscriptionUsageRefresh(),
  installPermissionUpdateNotice(),
  installThreadOutboxDelivery(),
  installComposerAttachmentUploads(),
  startIncomingShareInbox(),
  installAppShortcuts(linkToAppPath),
  installAgentNotificationNavigation(linkToAppPath, {
    isThreadStale: ({ environmentId, threadId, deliveredAtMs }) => {
      const envId = environmentId as EnvironmentId;
      const tid = threadId as ThreadId;
      const envShell = appAtomRegistry.get(environmentShell.stateValueAtom(envId));
      if (envShell.status !== "live" || appAtomRegistry.get(unconfirmedEnvironmentAtom(envId))) {
        return false;
      }
      const shell = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({ environmentId: envId, threadId: tid }),
      );
      if (shell !== null) {
        return isThreadNotificationStale(
          {
            ...shell.source,
            pendingSubagentRequest: shell.pendingSubagentRequest,
          },
          Date.now(),
          deliveredAtMs,
        );
      }
      if (envShell.removedAt.has(tid)) return true;
      return deliveredAtMs != null && Date.now() - deliveredAtMs >= MISSING_THREAD_STALE_GRACE_MS;
    },
    isForegroundAlertSuppressed: ({ environmentId, threadId }) => {
      const envId = environmentId as EnvironmentId;
      const tid = threadId as ThreadId;
      const envShell = appAtomRegistry.get(environmentShell.stateValueAtom(envId));
      if (envShell.status !== "live" || appAtomRegistry.get(unconfirmedEnvironmentAtom(envId))) {
        return false;
      }
      if (envShell.removedAt.has(tid)) return true;
      const shell = appAtomRegistry.get(
        environmentThreadShells.threadShellAtom({ environmentId: envId, threadId: tid }),
      );
      return shell !== null && (shell.source.archivedAt != null || shell.source.deletedAt != null);
    },
    subscribeThreadUpdates: (trigger) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const schedule = () => {
        if (AppState.currentState !== "active" || timer !== null) return;
        timer = setTimeout(() => {
          timer = null;
          trigger();
        }, 1_500);
      };
      const shellSubs = new Map<EnvironmentId, () => void>();
      const syncSubs = () => {
        const saved = new Set(
          appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.keys(),
        );
        for (const [envId, dispose] of shellSubs) {
          if (!saved.has(envId)) {
            dispose();
            shellSubs.delete(envId);
          }
        }
        for (const envId of saved) {
          if (shellSubs.has(envId)) continue;
          const stopShell = appAtomRegistry.subscribe(
            environmentShell.stateValueAtom(envId),
            (state) => {
              if (
                state.status === "live" &&
                !appAtomRegistry.get(unconfirmedEnvironmentAtom(envId))
              ) {
                schedule();
              }
            },
          );
          const stopUnconfirmed = appAtomRegistry.subscribe(
            unconfirmedEnvironmentAtom(envId),
            (unconfirmed) => {
              if (
                !unconfirmed &&
                appAtomRegistry.get(environmentShell.stateValueAtom(envId)).status === "live"
              ) {
                schedule();
              }
            },
          );
          shellSubs.set(envId, () => {
            stopShell();
            stopUnconfirmed();
          });
        }
      };
      const stopCatalog = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, syncSubs, {
        immediate: true,
      });
      return () => {
        stopCatalog();
        for (const dispose of shellSubs.values()) dispose();
        shellSubs.clear();
        if (timer !== null) clearTimeout(timer);
      };
    },
  }),
  installAgentAwareness(),
  installAppUpdateChecks(),
  installStoreUpdateChecks(),
  installServerVersionMismatchUpdateWatcher(),
  installShowcaseCapture(rootPathnameFromState),
];
disposeOnFoundationReplace(typeof module === "undefined" ? undefined : module.hot, () => {
  for (const dispose of appServiceDisposers) dispose();
});

// Cached shells are local reads that end in a fraction of this time; the limit keeps a failed
// read, or a list that does not lay out, from holding the splash screen.
const SPLASH_WAIT_MS = 1_500;

function SplashScreenCoordinator() {
  const { isReady } = useAppearancePreferences();
  const shellCachesRead = useAtomValue(shellCachesReadAtom);
  const homeRowsPending = useLaunchSplashHomeRowsPending();
  const [waitEnded, setWaitEnded] = useState(false);
  const [appReady, setAppReady] = useState(false);
  const reduceMotion = useReducedMotion();
  // Decided once: the animated splash takes over from the native one, or the native one hides alone.
  const [animated, setAnimated] = useState(() => LAUNCH_SPLASH_SUPPORTED && !reduceMotion);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- starts the limit on how long the splash screen waits for cached shells and their rows
  useEffect(() => {
    const timer = setTimeout(() => setWaitEnded(true), SPLASH_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- lets the splash screen go once preferences have loaded and the cached rows are laid out
  useEffect(() => {
    const canHide = splashCanHide({
      preferencesReady: isReady,
      shellCachesRead,
      // Home holds the splash in a layout effect of the commit that gives it rows. That can be
      // this commit, after this render read the store.
      homeRowsPending: homeRowsPending || launchSplashHomeRowsPending(),
      waitEnded,
    });
    if (!canHide || appReady) return;
    // oxlint-disable-next-line react/set-state-in-effect -- the rows store is read after the commit, so readiness cannot be derived in render
    setAppReady(true);
    settleLaunchSplashHomeRows();
    if (!animated) void SplashScreen.hide();
    markCrashReportingAppLoaded();
  }, [animated, appReady, isReady, shellCachesRead, homeRowsPending, waitEnded]);

  if (!animated) return null;
  return (
    <LaunchSplash
      ready={appReady}
      onShown={() => void SplashScreen.hide()}
      onDone={() => setAnimated(false)}
    />
  );
}

function QuickActionsLanguage() {
  const locale = useLocale();
  // Shortcuts published before the catalog loaded are English.
  const publishedLocale = useRef(DEFAULT_LOCALE);
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- the launcher keeps quick action titles from the last publish, so a language switch republishes them
  useEffect(() => {
    if (Platform.OS !== "android" || publishedLocale.current === locale) return;
    publishedLocale.current = locale;
    republishAppShortcuts();
  }, [locale]);
  return null;
}

function AndroidNotificationLanguage() {
  // Null until the saved language is on screen: native keeps the last one across launches.
  const locale = useSettledLocale();
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- publishes the app's language to the native notifications, which Android shows without JS
  useEffect(() => {
    if (Platform.OS === "android" && locale !== null)
      setAndroidNotificationStrings(androidNotificationStrings(locale));
  }, [locale]);
  return null;
}

export default function App() {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <AppearancePreferencesProvider>
        <I18nProvider>
          <AppContent />
        </I18nProvider>
      </AppearancePreferencesProvider>
    </RegistryContext.Provider>
  );
}

function AppContent() {
  const { themeAppearance } = useAppearancePreferences();
  const navigationTheme = useMobileNavigationTheme();

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- matches the Android navigation bar to the app theme, as StatusBar does for the status bar
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void requireNativeModule<{ setNavigationBarStyle(light: boolean): Promise<void> }>(
      "OniNativeControls",
    ).setNavigationBarStyle(themeAppearance === "light");
  }, [themeAppearance]);

  return (
    <>
      <QuickActionsLanguage />
      <AndroidNotificationLanguage />
      <SubscriptionUsageCoordinator />
      <ProfileClientPrefsSyncCoordinator />
      <GestureHandlerRootView
        className="flex-1"
        {...replayScrollPauseTouchHandlers}
        onTouchStartCapture={perfProbe?.touchStart}
        onTouchEndCapture={perfProbe?.touchEnd}
        onTouchCancelCapture={perfProbe?.touchEnd}
      >
        <KeyboardProvider statusBarTranslucent>
          <SafeAreaProvider>
            <StatusBar barStyle={themeAppearance === "dark" ? "light-content" : "dark-content"} />
            {/* native-stack needs the theme's dark flag to select dark native headers. */}
            <GlobalVoiceInputControl>
              <NativeLayoutMetricsProvider>
                <Navigation
                  ref={attachRootNavigation}
                  linking={appLinking}
                  onReady={handleNavigationReady}
                  theme={navigationTheme}
                  onStateChange={handleNavigationStateChange}
                />
                <Dialog.Host />
                <ThreadArrangementHost />
                <AgentSignInHost />
                <ShakeToReport />
                <ProjectChipIconRasterizer />
              </NativeLayoutMetricsProvider>
            </GlobalVoiceInputControl>
            <OverlayPortalHost />
          </SafeAreaProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
      {/* Last, so it draws over the app it is waiting for. */}
      <SplashScreenCoordinator />
    </>
  );
}
