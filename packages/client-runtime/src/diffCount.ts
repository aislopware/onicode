const diffCountFormats = new Map<string | undefined, Intl.NumberFormat>();

export function formatDiffCount(count: number, locale: string | undefined): string {
  let format = diffCountFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale);
    diffCountFormats.set(locale, format);
  }
  return format.format(count);
}
