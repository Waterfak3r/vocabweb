#!/usr/bin/env node
// Read-only report on the FSRS projection of a WeVocab SQLite database.
//
//   node backend/scripts/fsrs-migration-check.mjs <study.sqlite> [--now <ISO time>] [--days 14]
//
// Run it on a COPY of the production database after the new release has started once
// (or after `node backend/scripts/fsrs-migrate.mjs`). It never writes. Exit code 1 means a check failed.
import Database from "better-sqlite3";

const args = process.argv.slice(2);
const file = args.find((arg) => !arg.startsWith("--") && args[args.indexOf(arg) - 1] !== "--now" && args[args.indexOf(arg) - 1] !== "--days");
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
if (!file) {
  console.error("Usage: node backend/scripts/fsrs-migration-check.mjs <study.sqlite> [--now <ISO time>] [--days 14]");
  process.exit(2);
}
const now = Date.parse(option("--now", new Date().toISOString()));
if (!Number.isFinite(now)) {
  console.error("--now must be an ISO time");
  process.exit(2);
}
const horizon = Number(option("--days", "14"));
const db = new Database(file, { readonly: true, fileMustExist: true });

const formatters = new Map();
/**
 * YYYY-MM-DD of the learning day in the given IANA zone: the local calendar date, minus one day
 * before 04:00 local. Wall-clock arithmetic (not "minus 4 UTC hours") keeps DST days right, the
 * same rule as backend/src/study/learning-day.ts. Unreadable instants return undefined.
 */
function learningDayKey(ms, timeZone) {
  if (!Number.isFinite(ms)) return undefined;
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit" });
    formatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  const key = `${parts.year}-${parts.month}-${parts.day}`;
  return Number(parts.hour) < 4 ? addDays(key, -1) : key;
}
function addDays(key, days) {
  return new Date(Date.parse(`${key}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const failures = [];
const columns = new Set(db.prepare("PRAGMA table_info(study_states)").all().map((column) => column.name));
if (!columns.has("fsrs_level")) {
  console.error("No fsrs_* columns: this database has not been opened by the FSRS release yet.");
  process.exit(1);
}
const metadata = Object.fromEntries(db.prepare("SELECT key, value FROM metadata").all().map((row) => [row.key, row.value]));
const nullRows = db.prepare("SELECT COUNT(*) AS count FROM study_states WHERE fsrs_level IS NULL").get().count;
if (nullRows) failures.push(`${nullRows} study_states rows have no FSRS projection`);
if (metadata.fsrs_projection_generation !== metadata.study_state_generation) {
  failures.push(`fsrs_projection_generation ${metadata.fsrs_projection_generation} != study_state_generation ${metadata.study_state_generation} (an older release wrote after the last FSRS start; the next start rebuilds it)`);
}
if (metadata.fsrs_cutover_at === undefined) failures.push("fsrs_cutover_at is missing");

const zones = new Map();
for (const row of db.prepare("SELECT client_id, study_settings_json FROM clients").all()) {
  let zone = "Asia/Shanghai";
  try {
    const parsed = row.study_settings_json ? JSON.parse(row.study_settings_json) : undefined;
    // Same fallback as the server's resolveTimeZone: an unknown zone schedules in Asia/Shanghai.
    if (typeof parsed?.timeZone === "string") {
      new Intl.DateTimeFormat("en-US", { timeZone: parsed.timeZone });
      zone = parsed.timeZone;
    }
  } catch { /* keep default */ }
  zones.set(row.client_id, zone);
}

const rows = db.prepare(`
  SELECT client_id, level, next_review_at, fsrs_level, fsrs_due, fsrs_suspended
  FROM study_states
`).all();
const legacyLevels = [0, 0, 0, 0, 0];
const fsrsLevels = [0, 0, 0, 0, 0];
let suspended = 0;
const legacyDue = Array(horizon + 1).fill(0);
const fsrsDue = Array(horizon + 1).fill(0);
// 标熟 (suspended) words leave automatic review by design, so they are compared separately.
const suspendedLegacyDue = Array(horizon + 1).fill(0);
let sameDueDay = 0;
let bothScheduled = 0;
for (const row of rows) {
  const zone = zones.get(row.client_id) ?? "Asia/Shanghai";
  const today = learningDayKey(now, zone);
  legacyLevels[row.level] += 1;
  fsrsLevels[row.fsrs_level ?? 0] += 1;
  if (row.fsrs_suspended) suspended += 1;
  const legacyKey = row.level > 0 && row.next_review_at ? learningDayKey(Date.parse(row.next_review_at), zone) : undefined;
  const fsrsKey = row.fsrs_due && !row.fsrs_suspended ? learningDayKey(Date.parse(row.fsrs_due), zone) : undefined;
  if (legacyKey && fsrsKey) {
    bothScheduled += 1;
    if (legacyKey === fsrsKey) sameDueDay += 1;
  }
  for (let offset = 0; offset <= horizon; offset += 1) {
    const until = addDays(today, offset);
    if (legacyKey && legacyKey <= until) (row.fsrs_suspended ? suspendedLegacyDue : legacyDue)[offset] += 1;
    if (fsrsKey && fsrsKey <= until) fsrsDue[offset] += 1;
  }
}

const report = {
  database: file,
  now: new Date(now).toISOString(),
  events: db.prepare("SELECT COUNT(*) AS count FROM study_events").get().count,
  states: rows.length,
  metadata: {
    fsrs_cutover_at: metadata.fsrs_cutover_at,
    study_state_generation: metadata.study_state_generation,
    fsrs_projection_generation: metadata.fsrs_projection_generation,
  },
  levels: { legacy: legacyLevels, fsrs: fsrsLevels, fsrsSuspended: suspended },
  dueDayMatches: `${sameDueDay}/${bothScheduled}`,
  cumulativeDue: Object.fromEntries([0, 1, 3, 7, horizon].filter((offset, index, list) => offset <= horizon && list.indexOf(offset) === index)
    .map((offset) => [`+${offset}d`, { legacy: legacyDue[offset], fsrs: fsrsDue[offset] }])),
  // Old-release due counts of words now marked 标熟 (out of automatic review, not in "legacy" above).
  suspendedLegacyDue: Object.fromEntries([0, 1, 3, 7, horizon].filter((offset, index, list) => offset <= horizon && list.indexOf(offset) === index)
    .map((offset) => [`+${offset}d`, suspendedLegacyDue[offset]])),
  failures,
};
console.log(JSON.stringify(report, null, 2));
db.close();
process.exitCode = failures.length ? 1 : 0;
