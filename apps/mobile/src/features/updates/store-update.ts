import Constants from "expo-constants";
import * as SecureStore from "expo-secure-store";
import * as Updates from "expo-updates";
import { getMessages, msg } from "gt-react-native";
// Metro namespace imports evaluate unrelated React Native getters, including unavailable native modules.
import { AppState, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { whenProtectedDataAvailable } from "../../lib/protectedData";
import { isAppUpdateCheckAvailable, NOTHING_IS_LOST, runAppUpdateCheck } from "./app-updates";
import {
  isStoreUpdateSnoozed,
  parseMinimumSupportedVersion,
  parseStoreBuildFeed,
  resolveMobileClientRequiredVersionMismatch,
  resolveStoreUpdateOffer,
  STORE_UPDATE_SNOOZE_MS,
  type MobileClientVersionMismatch,
  type StoreFeed,
  type StoreUpdateSnooze,
} from "./store-update.logic";
import { appAtomRegistry } from "../../state/atom-registry";
import { workspaceConnections } from "../../state/workspace";

interface StoreUpdateConfig {
  readonly feedsUrl: string;
  readonly storeUrl: string;
  readonly storeName: string;
}

function readStoreUpdateConfig(): StoreUpdateConfig | null {
  const extra: unknown = Constants.expoConfig?.extra?.storeUpdate;
  if (typeof extra !== "object" || extra === null) return null;
  const { feedsUrl, iosUrl, androidUrl } = extra as Record<string, unknown>;
  const storeUrl = Platform.OS === "ios" ? iosUrl : androidUrl;
  if (typeof feedsUrl !== "string" || typeof storeUrl !== "string") return null;
  const storeName =
    Platform.OS === "android"
      ? "Google Play"
      : storeUrl.includes("beta.itunes.apple.com")
        ? "TestFlight"
        : "App Store";
  return { feedsUrl: feedsUrl.replace(/\/+$/u, ""), storeUrl, storeName };
}

const FEED_TIMEOUT_MS = 10_000;

/** Null for anything but a 200: a feed that cannot be read never blocks or nags. */
async function fetchFeedText(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStoreFeed(feedsUrl: string): Promise<StoreFeed> {
  const [store, desktop] = await Promise.all([
    fetchFeedText(`${feedsUrl}/${Platform.OS}/store.json`),
    fetchFeedText(`${feedsUrl}/macos/latest-mac.yml`),
  ]);
  return {
    latest: parseStoreBuildFeed(store),
    minimumSupportedVersion: parseMinimumSupportedVersion(desktop),
  };
}

const SNOOZE_STORAGE_KEY = "onicode.store-update-snooze.v1";

async function loadSnooze(): Promise<StoreUpdateSnooze | null> {
  try {
    await whenProtectedDataAvailable();
    const raw = await SecureStore.getItemAsync(SNOOZE_STORAGE_KEY);
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { version, until } = value as Record<string, unknown>;
    return typeof version === "string" && typeof until === "number" ? { version, until } : null;
  } catch {
    return null;
  }
}

const RECHECK_AFTER_MS = 15 * 60 * 1000;
const FOREGROUND_RECHECK_MS = 60 * 60 * 1000;
// How long the store takes to come forward after its link opens.
const STORE_HANDOFF_MS = 3_000;

/** Attempts an immediate over-the-air update first, then opens the platform store or release page. */
export async function openMobileAppUpdate(requiredVersion?: string | null): Promise<void> {
  if (isAppUpdateCheckAvailable()) {
    await runAppUpdateCheck({ applyMode: "immediate" });
  }
  const config = readStoreUpdateConfig();
  if (config !== null) {
    void tryOpenExternalUrl(config.storeUrl);
    return;
  }
  const releaseUrl = requiredVersion
    ? `https://github.com/aislopware/onicode/releases/tag/v${encodeURIComponent(requiredVersion)}`
    : "https://github.com/aislopware/onicode/releases";
  void tryOpenExternalUrl(releaseUrl);
}

/**
 * Watches connected environments for server-enforced client updates (`minClientVersion` or strict
 * version sync) and routes the user straight into the Force Update flow.
 */
export function installServerVersionMismatchUpdateWatcher(): () => void {
  const config = readStoreUpdateConfig();
  let disposed = false;
  let lastPromptedKey: string | null = null;
  let promptOpen = false;
  let triedOtaForKey: string | null = null;
  let blockingRequired = false;

  const present = (blocked: MobileClientVersionMismatch) => {
    if (disposed) return;
    const { hostLabel, mismatch, hasUsableEnvironment } = blocked;
    const requiredVersion = mismatch.minClientVersion ?? mismatch.serverVersion;
    const key = `${mismatch.reason}:${requiredVersion}:${hostLabel}:${hasUsableEnvironment ? "usable" : "sole"}`;
    const dismissible =
      mismatch.reason !== "client_below_min_version" || config === null || hasUsableEnvironment;
    blockingRequired = !dismissible;
    if (promptOpen || lastPromptedKey === key) return;
    lastPromptedKey = key;

    const showDialog = async () => {
      if (disposed) return;
      promptOpen = true;
      const m = await getMessages();
      if (disposed) {
        promptOpen = false;
        return;
      }
      const store = config?.storeName;
      const body =
        mismatch.reason === "client_below_min_version" && mismatch.minClientVersion !== null
          ? store !== undefined
            ? m(
                msg`${{ host: hostLabel }} requires Onicode ${{ minVersion: mismatch.minClientVersion }} or newer (this app is ${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Update from ${{ store }} to keep working.`,
              )
            : m(
                msg`${{ host: hostLabel }} requires Onicode ${{ minVersion: mismatch.minClientVersion }} or newer (this app is ${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Update Onicode to keep working.`,
              )
          : store !== undefined
            ? m(
                msg`${{ host: hostLabel }} runs Onicode ${{ serverVersion: mismatch.serverVersion }} (this app is ${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Update from ${{ store }} so both versions match.`,
              )
            : m(
                msg`${{ host: hostLabel }} runs Onicode ${{ serverVersion: mismatch.serverVersion }} (this app is ${{ clientVersion: mismatch.clientVersion ?? "unknown" }}). Update Onicode so both versions match.`,
              );

      Dialog.alert(
        m(msg("Update required")),
        `${body} ${m(NOTHING_IS_LOST)}`,
        [
          ...(dismissible
            ? [
                {
                  text: m(msg("Later")),
                  style: "cancel" as const,
                  onPress: () => {
                    promptOpen = false;
                  },
                },
              ]
            : []),
          {
            text: m(msg("Update")),
            onPress: () => {
              promptOpen = false;
              void openMobileAppUpdate(requiredVersion);
            },
          },
        ],
        {
          cancelable: dismissible,
          onDismiss: () => {
            promptOpen = false;
          },
        },
      );
    };

    if (triedOtaForKey !== key && isAppUpdateCheckAvailable()) {
      triedOtaForKey = key;
      void runAppUpdateCheck({ applyMode: "immediate" }).finally(() => {
        void showDialog();
      });
      return;
    }
    void showDialog();
  };

  const evaluate = () => {
    if (disposed) return;
    const environments = appAtomRegistry.get(workspaceConnections.environmentsAtom);
    const blocked = resolveMobileClientRequiredVersionMismatch(environments);
    if (blocked === null) {
      lastPromptedKey = null;
      blockingRequired = false;
      return;
    }
    present(blocked);
  };

  const unsubscribe = appAtomRegistry.subscribe(workspaceConnections.environmentsAtom, evaluate, {
    immediate: true,
  });
  const appStateSubscription = AppState.addEventListener("change", (next) => {
    if (next === "active" && !disposed && blockingRequired && !promptOpen) {
      lastPromptedKey = null;
      evaluate();
    }
  });
  return () => {
    disposed = true;
    appStateSubscription.remove();
    unsubscribe();
  };
}

/**
 * App-lifetime watch for a newer store binary: offers it at launch and on return to the app, and
 * keeps a required one on screen until the app is updated.
 */
export function installStoreUpdateChecks(): () => void {
  const config = readStoreUpdateConfig();
  const appVersion = Constants.expoConfig?.version;
  if (config === null || appVersion === undefined) return () => undefined;

  let disposed = false;
  let busy = false;
  let lastCheckedAt = 0;
  let required = false;
  let appliedOverTheAir = false;

  const openStore = () => {
    void tryOpenExternalUrl(config.storeUrl);
  };

  const check = async () => {
    if (disposed || busy) return;
    busy = true;
    lastCheckedAt = Date.now();
    const feed = await fetchStoreFeed(config.feedsUrl);
    const offer = resolveStoreUpdateOffer({
      appVersion,
      runtimeVersion: Updates.runtimeVersion,
      feed,
    });
    required = offer.kind === "required" && offer.via === "store";
    if (disposed || offer.kind === "none") {
      busy = false;
      return;
    }
    if (offer.kind === "required" && offer.via === "ota") {
      busy = false;
      // Once per launch: a feed that asks for an update nobody published must not loop.
      if (appliedOverTheAir || !isAppUpdateCheckAvailable()) return;
      appliedOverTheAir = true;
      await runAppUpdateCheck({ applyMode: "immediate" });
      return;
    }
    const { version } = offer;
    const store = config.storeName;
    const m = await getMessages();
    if (offer.kind === "required") {
      Dialog.alert(
        m(msg("Update required")),
        `${m(msg`This version of Onicode is no longer supported. Install ${{ version }} from ${{ store }} to keep working.`)} ${m(NOTHING_IS_LOST)}`,
        [
          {
            text: m(msg("Update")),
            onPress: () => {
              busy = false;
              openStore();
              // Still here means the store did not open, so the requirement comes back.
              setTimeout(() => {
                if (AppState.currentState === "active") void check();
              }, STORE_HANDOFF_MS);
            },
          },
        ],
        { cancelable: false },
      );
      return;
    }
    if (isStoreUpdateSnoozed(await loadSnooze(), version, Date.now())) {
      busy = false;
      return;
    }
    const snooze = () => {
      busy = false;
      void SecureStore.setItemAsync(
        SNOOZE_STORAGE_KEY,
        JSON.stringify({ version, until: Date.now() + STORE_UPDATE_SNOOZE_MS }),
      ).catch(() => {});
    };
    Dialog.alert(
      m(msg`Onicode ${{ version }} is available`),
      `${m(msg`Update from ${{ store }} to get it.`)} ${m(NOTHING_IS_LOST)}`,
      [
        { text: m(msg("Later")), style: "cancel", onPress: snooze },
        {
          text: m(msg("Update")),
          onPress: () => {
            snooze();
            openStore();
          },
        },
      ],
      { cancelable: true, onDismiss: snooze },
    );
  };

  void check();
  const subscription = AppState.addEventListener("change", (state) => {
    if (state !== "active") return;
    if (required || Date.now() - lastCheckedAt >= RECHECK_AFTER_MS) void check();
  });
  // A tablet left open never returns from the background.
  const timer = setInterval(() => {
    if (AppState.currentState === "active") void check();
  }, FOREGROUND_RECHECK_MS);
  return () => {
    disposed = true;
    subscription.remove();
    clearInterval(timer);
  };
}
