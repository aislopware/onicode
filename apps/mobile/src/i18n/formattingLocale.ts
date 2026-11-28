import { createContext, use } from "react";

import { DEFAULT_LOCALE } from "./locales";

export const FormattingLocaleContext = createContext(DEFAULT_LOCALE);

/** The UI language for numbers and dates, with the device's region when it speaks that language. */
export function useFormattingLocale(): string {
  return use(FormattingLocaleContext);
}
