import type { ClientSettings } from "@onicode/contracts";
import { vi } from "vite-plus/test";

import {
  __resetClientSettingsPersistenceForTests,
  updateClientSettings,
} from "../src/hooks/useSettings";
import { initializeI18n } from "../src/i18n/initializeI18n";
import { __resetI18nForTests, startI18n, whenLocaleReady } from "../src/i18n/runtime";
import { ensureLocalApi } from "../src/localApi";
import { act, disposeWithTest } from "./render";

export interface TestLocale extends Disposable {
  /** Saves another app language and waits for its catalog, as the Language setting does. */
  readonly setLanguage: (language: string) => Promise<void>;
}

/**
 * Runs the app's i18n runtime in `language` for one test, with settings kept in memory:
 * `using _locale = await testLocale("de")`, before the render. Dispose returns i18n, GT and
 * `<html lang>` to their startup state, so later tests see English with the browser's formatting.
 */
export async function testLocale(language: string): Promise<TestLocale> {
  using stack = new DisposableStack();
  const { persistence } = ensureLocalApi();
  let savedSettings: ClientSettings | null = null;
  stack.use(
    vi.spyOn(persistence, "getClientSettings").mockImplementation(async () => savedSettings),
  );
  stack.use(
    vi.spyOn(persistence, "setClientSettings").mockImplementation(async (settings) => {
      savedSettings = settings;
    }),
  );
  const lang = document.documentElement.getAttribute("lang");
  stack.defer(() => {
    __resetClientSettingsPersistenceForTests();
    __resetI18nForTests();
    // GTProvider leaves its locale in a cookie; this sets it back to English with an empty cache.
    initializeI18n(() => {});
    if (lang === null) document.documentElement.removeAttribute("lang");
    else document.documentElement.setAttribute("lang", lang);
  });
  __resetClientSettingsPersistenceForTests();
  const setLanguage = (next: string) =>
    act(async () => {
      await updateClientSettings({ language: next });
      await whenLocaleReady();
    });
  startI18n();
  await setLanguage(language);
  const owned = stack.move();
  return { setLanguage, [Symbol.dispose]: disposeWithTest(() => owned.dispose())[Symbol.dispose] };
}
