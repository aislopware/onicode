import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";

interface AndroidAgentNotifications {
  configure(deviceId: string, scheme: string, ongoingEnabled: boolean): void;
  /** Absent on native builds that predate it, whose notifications stay English. */
  setStrings?(strings: Readonly<Record<string, string>>): void;
  clear(): void;
  clearEnvironment(environmentId: string): void;
  setThreadOnScreen(path: string | null): void;
  /** Absent on native builds that predate cross-client stale-alert dismissal. */
  clearThread?(path: string): void;
  activeAlertPaths?(): ReadonlyArray<string>;
  /** Absent on native builds that predate post-time reporting for Android active alerts. */
  activeAlerts?(): ReadonlyArray<{ readonly path: string; readonly deliveredAtMs: number }>;
  openLiveUpdateSettings(): boolean;
}

const native =
  Platform.OS === "android"
    ? requireOptionalNativeModule<AndroidAgentNotifications>("OniAgentNotifications")
    : null;

export function supportsAndroidAgentNotifications(): boolean {
  return native !== null;
}

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  return (Array.isArray(scheme) ? scheme[0] : scheme) ?? "onicode";
}

/** The messaging service drops pushes addressed to another device id. */
export function configureAndroidAgentNotifications(
  deviceId: string,
  ongoingEnabled: boolean,
): void {
  native?.configure(deviceId, appScheme(), ongoingEnabled);
}

/** Kept natively, so notifications shown while JS is not running use the app's language. */
export function setAndroidNotificationStrings(strings: Readonly<Record<string, string>>): void {
  native?.setStrings?.(strings);
}

export function clearAndroidAgentNotifications(): void {
  native?.clear();
}

export function clearAndroidEnvironmentNotifications(environmentId: string): void {
  native?.clearEnvironment(environmentId);
}

export function setAndroidThreadOnScreen(path: string | null): void {
  native?.setThreadOnScreen(path);
}

export function clearAndroidThreadNotification(path: string): void {
  native?.clearThread?.(path);
}

export interface AndroidActiveAlert {
  readonly path: string;
  readonly deliveredAtMs?: number;
}

export function getAndroidActiveAlerts(): ReadonlyArray<AndroidActiveAlert> {
  if (native?.activeAlerts) return native.activeAlerts();
  return (native?.activeAlertPaths?.() ?? []).map((path) => ({ path }));
}

export function supportsAndroidLiveUpdateSettings(): boolean {
  return native !== null && Number(Platform.Version) >= 36;
}

export async function openAndroidLiveUpdateSettings(): Promise<void> {
  if (!native?.openLiveUpdateSettings()) {
    await Linking.openSettings();
  }
}
