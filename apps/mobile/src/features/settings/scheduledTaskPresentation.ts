import { mSource, msg, plural, select, part, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { hourCycleOption } from "../threads/messageTimestamp";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const INTERVAL_UNITS = [
  [
    7 * DAY,
    msg("Every week"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} week`, other: part`${{ count }} weeks` })}`,
  ],
  [
    DAY,
    msg("Every day"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} day`, other: part`${{ count }} days` })}`,
  ],
  [
    HOUR,
    msg("Every hour"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} hour`, other: part`${{ count }} hours` })}`,
  ],
  [
    MINUTE,
    msg("Every minute"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} minute`, other: part`${{ count }} minutes` })}`,
  ],
  [
    1_000,
    msg("Every second"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} second`, other: part`${{ count }} seconds` })}`,
  ],
  [
    1,
    msg("Every millisecond"),
    (count: number) =>
      msg`${plural({ count }, { one: part`${{ count }} millisecond`, other: part`${{ count }} milliseconds` })}`,
  ],
] as const;

export function formatScheduledTaskInterval(
  everyMs: number,
  resolve: MessageResolver = mSource,
): string {
  let remaining = everyMs;
  const parts: string[] = [];
  for (const [size, every, amount] of INTERVAL_UNITS) {
    const count = Math.floor(remaining / size);
    if (count === 0) continue;
    if (count === 1 && remaining === everyMs && remaining === size) return resolve(every);
    parts.push(resolve(amount(count)));
    remaining %= size;
  }
  return resolve(msg`Every ${{ duration: parts.join(" ") }}`);
}

function clockOptions(is24Hour: boolean | undefined): Intl.DateTimeFormatOptions {
  return { hour: "numeric", minute: "2-digit", ...hourCycleOption(is24Hour) };
}

/** A schedule's `H:MM` wall time, which names no date or zone. */
export function formatScheduledTimeOfDay(
  timeOfDay: string,
  is24Hour: boolean | undefined,
  locale: string | undefined,
): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  if (!match) return timeOfDay;
  // In UTC, so neither the device zone nor a DST gap can shift the wall time.
  return new Intl.DateTimeFormat(locale, {
    ...clockOptions(is24Hour),
    timeZone: "UTC",
  }).format(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
}

export function formatScheduledRunTime(
  date: Date,
  is24Hour: boolean | undefined,
  locale: string | undefined,
): string {
  return date.toLocaleTimeString(locale, clockOptions(is24Hour));
}

function localCalendarDay(date: Date): number {
  // Compare calendar days, not 24-hour spans: DST days can have 23 or 25 hours.
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
}

const WEEKDAY_KEYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;

export function formatNextScheduledTaskRun(
  nextRunAt: string,
  now: number,
  resolve: MessageResolver = mSource,
  is24Hour?: boolean,
  locale?: string,
): string {
  const next = new Date(nextRunAt);
  const current = new Date(now);
  const remaining = next.getTime() - now;
  if (!Number.isFinite(remaining)) return resolve(msg("Next run unavailable"));
  if (remaining <= 0) return resolve(msg("Next run due"));

  const days = localCalendarDay(next) - localCalendarDay(current);
  if (days === 0) {
    if (remaining < MINUTE) return resolve(msg("Next run in less than a minute"));
    const minutes = Math.round(remaining / MINUTE);
    if (minutes < 60) {
      return resolve(
        msg`${plural({ count: minutes }, { one: part`Next run in ${{ count: minutes }} minute`, other: part`Next run in ${{ count: minutes }} minutes` })}`,
      );
    }
    return resolve(
      msg`${plural({ count: Math.round(remaining / HOUR) }, { one: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hour`, other: part`Next run in ${{ count: Math.round(remaining / HOUR) }} hours` })}`,
    );
  }

  const time = formatScheduledRunTime(next, is24Hour, locale);
  if (days === 1) return resolve(msg`Next run tomorrow at ${{ time }}`);
  if (days <= 7) {
    return resolve(
      msg`${select({ day: WEEKDAY_KEYS[next.getDay()] ?? "saturday" }, { sunday: part`Next run next Sunday at ${{ time }}`, monday: part`Next run next Monday at ${{ time }}`, tuesday: part`Next run next Tuesday at ${{ time }}`, wednesday: part`Next run next Wednesday at ${{ time }}`, thursday: part`Next run next Thursday at ${{ time }}`, friday: part`Next run next Friday at ${{ time }}`, other: part`Next run next Saturday at ${{ time }}` })}`,
    );
  }
  const date = next.toLocaleDateString(locale, {
    month: "short",
    day: "numeric",
    ...(next.getFullYear() !== current.getFullYear() ? { year: "numeric" as const } : {}),
  });
  return resolve(msg`Next run ${{ date }} at ${{ time }}`);
}

const WEBHOOK_DELIVERY_LABELS: Record<string, string | Msg> = {
  dispatch_failed: msg("Run failed"),
  duplicate: msg({ context: "webhook delivery outcome" })`Duplicate`,
  coalesced: msg("Coalesced"),
  filtered: msg({ context: "webhook delivery outcome" })`Filtered`,
  rejected_signature: msg("Bad signature"),
  disabled: msg("Task paused"),
  rate_limited: msg("Rate limited"),
  expired: msg("Too old"),
};

/** What became of one webhook request. Outcomes added later show their server name. */
export function webhookDeliveryLabel(
  delivery: { readonly outcome: string; readonly pendingWindow?: boolean | undefined },
  resolve: MessageResolver = mSource,
): string {
  if (delivery.outcome === "accepted") {
    return delivery.pendingWindow
      ? resolve(msg("Opened window"))
      : resolve(msg({ context: "webhook delivery outcome" })`Ran`);
  }
  const label = WEBHOOK_DELIVERY_LABELS[delivery.outcome];
  return label ? resolve(label) : delivery.outcome.replaceAll("_", " ");
}

export function webhookDeliveryFailed(outcome: string): boolean {
  return outcome === "dispatch_failed" || outcome === "rejected_signature";
}
