import { getCurrentMessages, mFallback, type M, type Msg } from "gt-react";

import { DEFAULT_LOCALE } from "./locales";

export type MessageResolver = M;

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;

let activeLocale = DEFAULT_LOCALE;
let formattingLocale: string | undefined;

/** The runtime calls this once the locale's catalog is loaded, before React renders it. */
export function setActiveLocale(locale: string, formatting?: string): void {
  activeLocale = locale;
  formattingLocale = formatting;
}

/** The catalog language outside React, for lookups and plural rules. */
export function getActiveLocale(): string {
  return activeLocale;
}

/** The locale for numbers and dates outside React; undefined formats with the host's. */
export function getFormattingLocale(): string | undefined {
  return formattingLocale;
}
/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (toasts, stores, announcements). Components use `useMessages()` so they re-render on a switch;
 * text set outside React is set again in a GT `onCurrentMessagesChange()` listener.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => (getCurrentMessages() ?? mFallback)(message, values)) as M;
