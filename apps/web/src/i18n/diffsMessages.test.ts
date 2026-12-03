import { i18n } from "@pierre/diffs";
import { isMsg } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { DIFFS_MESSAGES } from "./diffsMessages";
import { SUPPORTED_LOCALES } from "./locales";

const catalogs = import.meta.glob<Record<string, string>>("./translations/*.json", {
  eager: true,
  import: "default",
});
const english = catalogs["./translations/en.json"]!;

describe("diff view messages", () => {
  // Pierre throws on ICU it cannot compile, which would drop the whole locale back to English.
  it.each(SUPPORTED_LOCALES)("compile in Pierre for %s", (locale) => {
    const catalog = catalogs[`./translations/${locale}.json`]!;
    for (const [key, message] of Object.entries(DIFFS_MESSAGES)) {
      const hashes = isMsg(message)
        ? [message.$_hash]
        : Object.keys(english).filter((hash) => english[hash] === message);
      expect(hashes, key).not.toHaveLength(0);
      for (const hash of hashes) {
        const entry = catalog[hash];
        expect(typeof entry, key).toBe("string");
        expect(() => i18n.set({ locale, messages: { [key]: entry } }), key).not.toThrow();
        expect(i18n.t(key as keyof typeof DIFFS_MESSAGES, { count: 2 })).not.toBe("");
      }
    }
    i18n.set();
  });
});
