/**
 * Learning-day arithmetic independent of the server's TZ. A learning day starts at 04:00 in the
 * learner's IANA time zone.
 */
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const LEARNING_DAY_START_HOUR = 4;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const QUARTER_HOUR_MS = 900_000;

const formatters = new Map<string, Intl.DateTimeFormat>();
const offsetCaches = new Map<string, Map<number, number>>();
const validZones = new Map<string, boolean>();

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > 64) return false;
  const known = validZones.get(value);
  if (known !== undefined) return known;
  let valid = false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    valid = true;
  } catch {
    valid = false;
  }
  if (validZones.size > 1_000) validZones.clear();
  validZones.set(value, valid);
  return valid;
}

export function resolveTimeZone(value: unknown): string {
  return isValidTimeZone(value) ? value : DEFAULT_TIME_ZONE;
}

function formatterOf(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

// JS dates end at ±8.64e15 ms; keep two days of headroom so zone arithmetic near the edge stays finite.
const MAX_DATE_MS = 8.64e15 - 2 * DAY_MS;

/** Wall-clock minus UTC in ms. Real-world offsets change only on quarter-hour boundaries. */
function zoneOffset(ms: number, timeZone: string): number {
  const bucket = Math.floor(ms / QUARTER_HOUR_MS);
  let cache = offsetCaches.get(timeZone);
  if (!cache) {
    cache = new Map();
    offsetCaches.set(timeZone, cache);
  }
  const cached = cache.get(bucket);
  if (cached !== undefined) return cached;
  const instant = bucket * QUARTER_HOUR_MS;
  const parts = formatterOf(timeZone).formatToParts(new Date(instant));
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wall = Date.UTC(value("year"), value("month") - 1, value("day"), value("hour"), value("minute"));
  const offset = wall - instant;
  if (cache.size > 200_000) cache.clear();
  cache.set(bucket, offset);
  return offset;
}

/** Integer learning-day index: days since 1970-01-01 of (local wall clock − 4h). */
export function learningDayOf(ms: number, timeZone: string): number {
  // A corrupt stored timestamp must not take the whole projection down; it counts as the epoch.
  if (!(Math.abs(ms) <= MAX_DATE_MS)) ms = 0;
  return Math.floor((ms + zoneOffset(ms, timeZone) - LEARNING_DAY_START_HOUR * HOUR_MS) / DAY_MS);
}

/** The instant at which a learning day begins (04:00 local). */
export function learningDayStart(dayIndex: number, timeZone: string): number {
  const wall = dayIndex * DAY_MS + LEARNING_DAY_START_HOUR * HOUR_MS;
  let guess = wall - zoneOffset(wall, timeZone);
  guess = wall - zoneOffset(guess, timeZone);
  return guess;
}

/** `YYYY-MM-DD` label of a learning day. */
export function learningDayKey(dayIndex: number): string {
  return new Date(dayIndex * DAY_MS).toISOString().slice(0, 10);
}

export function learningDayKeyOf(ms: number, timeZone: string): string {
  return learningDayKey(learningDayOf(ms, timeZone));
}

