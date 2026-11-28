import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

const UNITS = [
  (size: string) => msg("{size} B", { size }),
  (size: string) => msg("{size} KB", { size }),
  (size: string) => msg("{size} MB", { size }),
  (size: string) => msg("{size} GB", { size }),
  (size: string) => msg("{size} TB", { size }),
  (size: string) => msg("{size} PB", { size }),
];

const numberFormats = new Map<string, Intl.NumberFormat>();

/** `value` with `digits` decimals in `locale`, or up to `digits` when `trimZeros` is set. */
export function formatDecimal(
  value: number,
  locale: string | undefined,
  digits: number,
  trimZeros = false,
): string {
  const key = `${locale}:${digits}:${trimZeros}`;
  let format = numberFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale, {
      minimumFractionDigits: trimZeros ? 0 : digits,
      maximumFractionDigits: digits,
      useGrouping: false,
    });
    numberFormats.set(key, format);
  }
  return format.format(value);
}

const fractionDigits = (value: number) =>
  Number(value.toFixed(2)) < 10 ? 2 : Number(value.toFixed(1)) < 100 ? 1 : 0;

function formatScaled(
  bytes: number,
  locale: string | undefined,
  resolve: MFunctionType,
  trimZeros: boolean,
): string {
  let value = Math.max(0, bytes);
  if (Math.round(value) < 1024) return resolve(UNITS[0]!(formatDecimal(value, locale, 0)));
  let unit = 0;
  // Pick the unit after rounding, so 1023.6 KB reads "1.00 MB", not "1024 KB".
  while (Number(value.toFixed(fractionDigits(value))) >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return resolve(UNITS[unit]!(formatDecimal(value, locale, fractionDigits(value), trimZeros)));
}

/** Binary sizes to three significant digits: 1.50 KB, 15.0 MB, 150 GB. */
export function formatBytes(
  bytes: number,
  locale: string | undefined,
  resolve: MFunctionType = mFallback,
): string {
  return formatScaled(bytes, locale, resolve, false);
}

/** Capacities without trailing zeros: 48 GB, 16.8 GB, 1.82 TB. */
export function formatCapacity(
  bytes: number,
  locale: string | undefined,
  resolve: MFunctionType = mFallback,
): string {
  return formatScaled(bytes, locale, resolve, true);
}
