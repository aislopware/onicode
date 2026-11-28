let deviceLocaleCycle: { readonly uses24Hour: boolean | undefined } | null = null;
function deviceLocaleUses24Hour(): boolean | undefined {
  if (deviceLocaleCycle === null) {
    const { hourCycle } = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions();
    deviceLocaleCycle = {
      uses24Hour: hourCycle === undefined ? undefined : hourCycle === "h23" || hourCycle === "h24",
    };
  }
  return deviceLocaleCycle.uses24Hour;
}

/**
 * Times print in the app's formatting locale on the device's clock: `is24Hour` is the system
 * setting when native code reports it, else the device locale's own hour cycle.
 */
export function hourCycleOption(
  is24Hour: boolean | undefined,
): Pick<Intl.DateTimeFormatOptions, "hourCycle"> {
  const uses24Hour = is24Hour ?? deviceLocaleUses24Hour();
  return uses24Hour === undefined ? {} : { hourCycle: uses24Hour ? "h23" : "h12" };
}

// Formatters pin the default zone when built, and Hermes keeps Date's local offset until a cold
// start (react/react-native#59131), so formatting and day checks follow the zone Intl reports.
function buildFormatters(timeZone: string, locale: string, is24Hour: boolean | undefined) {
  return {
    timeZone,
    time: new Intl.DateTimeFormat(locale, {
      hour: "numeric",
      minute: "2-digit",
      timeZone,
      ...hourCycleOption(is24Hour),
    }),
    date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone }),
    dateWithYear: new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone }),
  };
}

// Reading the zone builds a formatter (tens of µs), so feed rows share one read per second.
const ZONE_RECHECK_MS = 1_000;
let timeZone: string | null = null;
let zoneCheckedAt = 0;
function currentTimeZone(): string {
  const now = Date.now();
  if (timeZone === null || Math.abs(now - zoneCheckedAt) >= ZONE_RECHECK_MS) {
    zoneCheckedAt = now;
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  return timeZone;
}

/**
 * Time only for today's messages; older ones lead with the day and month. `locale` is the app's
 * formatting locale and `is24Hour` the system clock setting, as `hourCycleOption` takes it.
 */
export function createMessageTimeFormatter(is24Hour: boolean | undefined, locale: string) {
  let formatters: ReturnType<typeof buildFormatters> | null = null;
  return (input: string, nowMs: number = Date.now()): string => {
    const timestamp = Date.parse(input);
    if (Number.isNaN(timestamp)) return "";
    const zone = currentTimeZone();
    if (formatters?.timeZone !== zone) formatters = buildFormatters(zone, locale, is24Hour);
    const f = formatters;
    const time = f.time.format(timestamp);
    const dateWithYear = f.dateWithYear.format(timestamp);
    if (dateWithYear === f.dateWithYear.format(nowMs)) return time;
    const sameYear = f.year.format(timestamp) === f.year.format(nowMs);
    return `${sameYear ? f.date.format(timestamp) : dateWithYear} ${time}`;
  };
}
