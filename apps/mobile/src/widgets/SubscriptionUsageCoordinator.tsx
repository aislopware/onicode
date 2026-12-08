import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react-native";
import * as Linking from "expo-linking";
import { useEffect } from "react";
import { Platform } from "react-native";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { useSystem24HourClock } from "../features/threads/useMessageTimeFormatter";
import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "../state/presentation";
import { publishSubscriptionUsage } from "./publishSubscriptionUsage";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";
import { useSubscriptionUsageWidgetInstalled } from "./subscriptionUsageWidgetPresence";
import { createWidgetTheme } from "./widgetTheme";
import { useSettledLocale } from "../i18n/I18nProvider";
import { useFormattingLocale } from "../i18n/formattingLocale";
import type { MessageResolver } from "../i18n/messages";

// Isolate quota changes from the much busier thread/config presentation stream.
// One atom per UI language and clock, so switching either republishes the widget's copy.
const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

function makeSnapshotAtom(
  resolve: MessageResolver,
  is24Hour: boolean | undefined,
  formattingLocale: string,
) {
  return Atom.make((get) =>
    buildSubscriptionUsageSnapshot(
      get(environmentPresentations.presentationsWithProvidersAtom),
      Linking.createURL("settings/usage", { queryParams: { tab: "limits" } }),
      Platform.OS === "android" ? Infinity : 6,
      resolve,
      is24Hour,
      formattingLocale,
    ),
  ).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));
}

function snapshotAtom(
  locale: string,
  formattingLocale: string,
  resolve: MessageResolver,
  is24Hour: boolean | undefined,
) {
  const key = `${locale}:${formattingLocale}:${is24Hour}`;
  let atom = snapshotAtoms.get(key);
  if (atom === undefined) {
    atom = makeSnapshotAtom(resolve, is24Hour, formattingLocale);
    snapshotAtoms.set(key, atom);
  }
  return atom;
}

function SubscriptionUsagePublisher() {
  const {
    themeMode,
    themeAppearance,
    themeVariablesByAppearance,
    isReady: appearanceReady,
  } = useAppearancePreferences();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const resolve = useMessages();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const languageReady = useSettledLocale() !== null;
  const is24Hour = useSystem24HourClock();
  const snapshot = useAtomValue(snapshotAtom(locale, formattingLocale, resolve, is24Hour));
  const androidAppearance = Platform.OS === "android" ? themeAppearance : null;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- publishes subscription usage and theme to the native home screen widget
  useEffect(() => {
    if (!catalog.isReady || !appearanceReady || !languageReady) return;
    void Promise.resolve()
      .then(() =>
        publishSubscriptionUsage({
          ...snapshot,
          theme: createWidgetTheme(themeMode, themeVariablesByAppearance),
        }),
      )
      .catch((error: unknown) => {
        console.warn("Could not update subscription usage widget", error);
      });
  }, [
    catalog.isReady,
    appearanceReady,
    languageReady,
    snapshot,
    themeMode,
    themeVariablesByAppearance,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Android stores resolved colors; System appearance changes must republish them.
    androidAppearance,
  ]);
  return null;
}

export function SubscriptionUsageCoordinator() {
  const widgetInstalled = useSubscriptionUsageWidgetInstalled();
  if (!widgetInstalled) return null;
  return <SubscriptionUsagePublisher />;
}
