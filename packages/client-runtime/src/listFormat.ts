import { mSource, msg, type M } from "gt-i18n";

let conjunction: { locale: string | undefined; formatter: Intl.ListFormat } | undefined;

/** "A, B, and C" in `locale`. Hermes ships without Intl.ListFormat, so it joins with `resolve`. */
export function formatConjunctionList(
  items: ReadonlyArray<string>,
  locale: string | undefined,
  resolve: M = mSource,
): string {
  if (typeof Intl.ListFormat === "function") {
    if (conjunction === undefined || conjunction.locale !== locale) {
      conjunction = { locale, formatter: new Intl.ListFormat(locale, { type: "conjunction" }) };
    }
    return conjunction.formatter.format(items);
  }
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) {
    return resolve(
      msg({ context: "list of two" })`${{ first: items[0]! }} and ${{ second: items[1]! }}`,
    );
  }
  let list = resolve(
    msg({
      context: "last two items of a list of three or more",
    })`${{ first: items.at(-2)! }}, and ${{ last: items.at(-1)! }}`,
  );
  for (let index = items.length - 3; index >= 0; index -= 1) {
    list = resolve(
      msg({
        context: "an item followed by the rest of a list",
      })`${{ first: items[index]! }}, ${{ rest: list }}`,
    );
  }
  return list;
}
