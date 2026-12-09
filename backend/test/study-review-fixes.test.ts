// Regression tests for the FSRS redesign review (.supervisor/study-redesign-review.md).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { BaseStore, InMemoryStudyStore, type State } from "../src/study/store.js";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import type { StudyRoundView, StudyWordEntry, WordbookStudyPreferences } from "../src/study/types.js";

const ACCOUNT = "review-fix-account-123456";
const ANON = "review-fix-anon-1234567890";

class InspectableStore extends BaseStore {
  constructor(public data: State, now?: () => Date) { super(now); }
  protected async load() { return this.data; }
  protected async save(state: State) { this.data = state; }
}

function emptyState(): State {
  return { version: 3, catalog: [], revisions: [], contributions: [], clients: {}, users: [], userAvatars: {}, sessions: [] } as unknown as State;
}

function entry(word: string): StudyWordEntry {
  return { word, phonetic: "", source: "user", meanings: [{ pos: "noun", definition: `${word} definition` }] };
}

function words(count: number, prefix = "word"): StudyWordEntry[] {
  return Array.from({ length: count }, (_, index) => entry(`${prefix}${String(index).padStart(2, "0")}`));
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "vacab-review-fix-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return path.join(directory, "study.sqlite");
}

async function answer(store: BaseStore, client: string, round: StudyRoundView, response: "know" | "vague" | "unknown" | "mastered") {
  const result = await store.answerStudyRound(client, round.id, { taskId: round.queue[0]!.id, response, operationId: randomUUID(), revision: round.revision });
  assert.equal(result.kind, "updated");
  return (result as { round: StudyRoundView }).round;
}

/** Copy an existing study_events row as a template, overriding the given columns. */
function insertEvent(db: Database.Database, overrides: Record<string, unknown>) {
  const template = db.prepare("SELECT * FROM study_events ORDER BY sequence DESC LIMIT 1").get() as Record<string, unknown>;
  const row = { ...template, id: randomUUID(), sequence: Number(template.sequence) + 1, ...overrides };
  db.prepare(`INSERT INTO study_events (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
}

// P0-1
test("undo after an anonymous merge never retracts the account's own events", async () => {
  const store = new InspectableStore(emptyState());
  const accountBook = await store.createMyWordbook(ACCOUNT, { title: "Account", words: words(1, "acc") });
  const accountWord = (await store.listWords(ACCOUNT, accountBook.id))![0]!;
  await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: accountBook.id, wordId: accountWord.id, verdict: "know" });

  const anonBook = await store.createMyWordbook(ANON, { title: "Anonymous", words: words(2, "anon") });
  let round = (await store.startStudyRound(ANON, { wordbookId: anonBook.id, mode: "new" }))!.round;
  round = await answer(store, ANON, round, "know");
  assert.equal(round.canUndo, true);

  // A colliding event id (imported or migrated data) forces mergeClients to remap it.
  store.data.clients[ACCOUNT]!.events[0]!.id = store.data.clients[ANON]!.events[0]!.id;
  await store.mergeClients(ANON, ACCOUNT);

  const result = await store.undoStudyRound(ACCOUNT, round.id, round.revision);
  // Whatever the undo does, the account's earlier answer must survive it.
  assert.equal((await store.listWords(ACCOUNT, accountBook.id))![0]!.level, 1);
  assert.equal(store.data.clients[ACCOUNT]!.events.filter((event) => event.wordbookId === accountBook.id).length, 1);
  if (result.kind === "updated") assert.equal(result.round.canUndo, false);
});

// P0-2
test("a word marked as known and later missed in review comes back to automatic review", async () => {
  let clock = new Date("2026-08-29T02:00:00.000Z");
  const store = new InMemoryStudyStore({ now: () => clock });
  const book = await store.createMyWordbook(ACCOUNT, { title: "Marks", words: words(2) });
  const [missed, kept] = (await store.listWords(ACCOUNT, book.id))!;
  for (const item of [missed!, kept!]) {
    await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
    await store.recordEvent(ACCOUNT, { kind: "mark", wordbookId: book.id, wordId: item.id, level: 4 });
  }
  // The ladder release kept 标熟 words in long-term review; this one was missed there.
  clock = new Date("2026-09-25T02:00:00.000Z");
  await store.recordEvent(ACCOUNT, { kind: "flashcard", wordbookId: book.id, wordId: missed!.id, verdict: "unknown" });
  await store.recordEvent(ACCOUNT, { kind: "flashcard", wordbookId: book.id, wordId: kept!.id, verdict: "know" });
  const [afterMiss, afterKnow] = (await store.listWords(ACCOUNT, book.id))!;
  assert.notEqual(afterMiss!.suspended, true);
  assert.ok(afterMiss!.level < 4);
  assert.ok(afterMiss!.nextReviewAt);
  // Recalling a 标熟 word correctly keeps it out of automatic review.
  assert.equal(afterKnow!.suspended, true);
});

// P1-3
test("a corrupt timestamp in history does not block the FSRS projection", async (t) => {
  const databaseFile = await fixture(t);
  const clock = new Date("2026-03-01T09:00:00.000Z");
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  const book = await store.createMyWordbook(ACCOUNT, { title: "Dirty", words: words(2) });
  const items = (await store.listWords(ACCOUNT, book.id))!;
  await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: items[0]!.id, verdict: "know" });
  store.close();

  const db = new Database(databaseFile);
  const baseline = {
    kind: "mark", wordbookId: book.id, word: items[1]!.word, wordId: items[1]!.id, level: 2, occurredAt: "not-a-date",
    retainedState: { recognitionStreak: 0, reviewIntervalDays: Number.NaN, nextReviewAt: "not-a-date", easeFactor: Number.NaN, relearning: false },
  };
  insertEvent(db, { wordbook_word_id: items[1]!.id, word_snapshot: items[1]!.word, kind: "mark", occurred_at: "not-a-date", data_json: JSON.stringify(baseline) });
  db.prepare("UPDATE metadata SET value = '-1' WHERE key = 'fsrs_projection_generation'").run();
  db.close();

  const reopened = new SqliteStudyStore(databaseFile, { now: () => clock });
  await reopened.checkHealth();
  const listed = (await reopened.listWords(ACCOUNT, book.id))!;
  assert.equal(listed[0]!.level, 1);
  assert.ok(await reopened.getDashboard(ACCOUNT, book.id));
  reopened.close();
  const inspect = new Database(databaseFile, { readonly: true });
  assert.equal((inspect.prepare("SELECT COUNT(*) AS count FROM study_states WHERE fsrs_level IS NULL").get() as { count: number }).count, 0);
  inspect.close();
});

// P1-4
test("an avatar change before startup does not hide writes from an older release", async (t) => {
  const databaseFile = await fixture(t);
  const clock = new Date("2026-03-01T09:00:00.000Z");
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  const created = await store.createUser("avatar_user", "hash", ACCOUNT);
  assert.equal(created.kind, "created");
  const userId = (created as { user: { id: string } }).user.id;
  const book = await store.createMyWordbook(ACCOUNT, { title: "Avatar", words: words(1) });
  const wordId = (await store.listWords(ACCOUNT, book.id))![0]!.id;
  await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId, verdict: "know" });
  store.close();

  // An older release reviews the same word: it appends an event, updates the ladder columns of the
  // existing row (so no fsrs_* column is NULL) and bumps the generation.
  const db = new Database(databaseFile);
  const later = "2026-03-03T09:00:00.000Z";
  const template = db.prepare("SELECT data_json FROM study_events LIMIT 1").get() as { data_json: string };
  insertEvent(db, { kind: "flashcard", occurred_at: later, data_json: JSON.stringify({ ...JSON.parse(template.data_json), kind: "flashcard", verdict: "know", occurredAt: later }) });
  db.prepare("UPDATE study_states SET review_interval_days = 3, last_studied_at = ?").run(later);
  db.prepare("UPDATE metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = 'study_state_generation'").run();
  db.close();

  const reopened = new SqliteStudyStore(databaseFile, { now: () => new Date("2026-03-03T10:00:00.000Z") });
  await reopened.setUserAvatar(userId, null);
  await reopened.checkHealth();
  reopened.close();
  const inspect = new Database(databaseFile, { readonly: true });
  const row = inspect.prepare("SELECT fsrs_reps FROM study_states").get() as { fsrs_reps: number };
  assert.equal(row.fsrs_reps, 2);
  inspect.close();
});

// P1-1
test("reviewing ahead skips words already rated today", async () => {
  let clock = new Date("2026-10-01T02:00:00.000Z");
  const store = new InMemoryStudyStore({ now: () => clock });
  const book = await store.createMyWordbook(ACCOUNT, { title: "Ahead", words: words(40) });
  const items = (await store.listWords(ACCOUNT, book.id))!;
  for (const item of items.slice(0, 20)) await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
  clock = new Date("2026-10-02T02:00:00.000Z");
  const today = new Set(items.slice(20, 40).map((item) => item.id));
  for (const item of items.slice(20, 40)) {
    await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "unknown" });
    await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
  }
  const round = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "review", scope: "ahead" }))!.round;
  assert.ok(round.wordIds.length > 0);
  assert.deepEqual(round.wordIds.filter((id) => today.has(id)), []);
});

test("SQLite review-ahead selection also skips words already rated today", async (t) => {
  const databaseFile = await fixture(t);
  let clock = new Date("2026-10-01T02:00:00.000Z");
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  const book = await store.createMyWordbook(ACCOUNT, { title: "Ahead", words: words(30) });
  const items = (await store.listWords(ACCOUNT, book.id))!;
  for (const item of items.slice(0, 10)) await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
  clock = new Date("2026-10-02T02:00:00.000Z");
  const today = new Set(items.slice(10, 30).map((item) => item.id));
  for (const item of items.slice(10, 30)) {
    await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "unknown" });
    await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
  }
  const round = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "review", scope: "ahead" }))!.round;
  assert.ok(round.wordIds.length > 0);
  assert.deepEqual(round.wordIds.filter((id) => today.has(id)), []);
  store.close();
});

// P1-7
test("a reordered exercise list counts as a manual choice", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(ACCOUNT, { title: "Order", words: words(1) });
  const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["meaning-choice", "self-rating"] as Array<"self-rating" | "meaning-choice"> };
  const preferences: WordbookStudyPreferences = {
    plan: { newWords: 20, dictation: 15, backlogReviews: 50 },
    modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
  };
  await store.updateMyWordbook(ACCOUNT, book.id, { studyPreferences: preferences });
  assert.deepEqual((await store.getMyWordbook(ACCOUNT, book.id))!.studyPreferences!.modes.new.exerciseTypes, ["meaning-choice", "self-rating"]);
});

// P2-3
test("undoing a finished round conflicts once a newer round of the same kind is active", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(ACCOUNT, { title: "Rounds", words: words(10) });
  const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating"] as Array<"self-rating" | "meaning-choice">, exerciseTypesCustomized: true };
  await store.updateMyWordbook(ACCOUNT, book.id, { studyPreferences: {
    plan: { newWords: 10, dictation: 15, backlogReviews: 50, groupSize: 5 },
    modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
  } });
  let first = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "new" }))!.round;
  while (first.queue.length) first = await answer(store, ACCOUNT, first, "know");
  assert.ok(first.completedAt);
  const second = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "new" }))!;
  assert.equal(second.resumed, false);
  assert.notEqual(second.round.id, first.id);
  const result = await store.undoStudyRound(ACCOUNT, first.id, first.revision);
  assert.equal(result.kind, "conflict");
  const active = (await store.getDashboard(ACCOUNT, book.id))!.activeRounds.filter((item) => item.mode === "new");
  assert.equal(active.length, 1);
});

// P2-4
test("skipping to another word clears the undo stack", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(ACCOUNT, { title: "Rotate", words: words(4) });
  let round = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "new" }))!.round;
  round = await answer(store, ACCOUNT, round, "know");
  const rotated = await store.rotateStudyRound(ACCOUNT, round.id, round.revision);
  assert.equal(rotated.kind, "updated");
  round = (rotated as { round: StudyRoundView }).round;
  assert.equal(round.canUndo, false);
  round = await answer(store, ACCOUNT, round, "know");
  const undone = await store.undoStudyRound(ACCOUNT, round.id, round.revision);
  assert.equal(undone.kind, "updated");
  assert.equal((undone as { round: StudyRoundView }).round.canUndo, false);
});

// P1-5 / P2-2
test("the migration check script counts learning days correctly on a DST spring-forward day", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const databaseFile = await fixture(t);
  const clock = new Date("2026-03-07T15:00:00.000Z"); // 10:00 EST
  const store = new SqliteStudyStore(databaseFile, { now: () => clock });
  await store.updateStudySettings(ACCOUNT, { timeZone: "America/New_York" });
  const book = await store.createMyWordbook(ACCOUNT, { title: "DST", words: words(2) });
  const items = (await store.listWords(ACCOUNT, book.id))!;
  for (const item of items) await store.recordEvent(ACCOUNT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
  await store.recordEvent(ACCOUNT, { kind: "mark", wordbookId: book.id, wordId: items[1]!.id, level: 4 });
  store.close();
  // Treat that history as written by the ladder release, then let the FSRS release project it.
  const db = new Database(databaseFile);
  db.prepare("UPDATE metadata SET value = ? WHERE key = 'fsrs_cutover_at'").run("2026-03-07T16:00:00.000Z");
  db.prepare("UPDATE metadata SET value = '-1' WHERE key = 'fsrs_projection_generation'").run();
  db.close();
  const reopened = new SqliteStudyStore(databaseFile, { now: () => new Date("2026-03-07T16:00:00.000Z") });
  await reopened.checkHealth();
  reopened.close();

  const script = path.resolve("scripts/fsrs-migration-check.mjs");
  const output = execFileSync(process.execPath, [script, databaseFile, "--now", "2026-03-07T16:00:00.000Z"], { encoding: "utf8" });
  const report = JSON.parse(output) as { dueDayMatches: string; cumulativeDue: Record<string, { legacy: number; fsrs: number }>; failures: string[] };
  assert.deepEqual(report.failures, []);
  assert.equal(report.dueDayMatches, "1/1");
  // 标熟 words leave automatic review by design; the comparison covers the words that stay in it.
  for (const counts of Object.values(report.cumulativeDue)) assert.equal(counts.legacy, counts.fsrs);

  // Review 2, P2-2: a corrupt stored zone falls back to Asia/Shanghai like the server instead of crashing.
  const dirty = new Database(databaseFile);
  dirty.prepare("UPDATE clients SET study_settings_json = json_set(study_settings_json, '$.timeZone', 'Mars/Olympus')").run();
  dirty.close();
  const dirtyOutput = execFileSync(process.execPath, [script, databaseFile, "--now", "2026-03-07T16:00:00.000Z"], { encoding: "utf8" });
  assert.ok(Array.isArray((JSON.parse(dirtyOutput) as { failures: string[] }).failures));
});

// Review 2, P2-4: the extreme end of the JS date range must not turn learning days into NaN.
test("learning days stay finite at the edges of the JS date range", async () => {
  const { learningDayOf } = await import("../src/study/learning-day.js");
  for (const zone of ["Asia/Shanghai", "America/New_York", "Pacific/Kiritimati"]) {
    for (const ms of [8.64e15, -8.64e15, 8.64e15 - 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.ok(Number.isFinite(learningDayOf(ms, zone)), `${zone} ${ms}`);
    }
  }
});

// P2-1
test("backing up an old-release database leaves its schema untouched", async (t) => {
  const databaseFile = await fixture(t);
  const legacy = new Database(databaseFile);
  legacy.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO metadata VALUES ('marker', 'old');");
  legacy.close();
  const store = new SqliteStudyStore(databaseFile);
  const backupFile = path.join(path.dirname(databaseFile), "backup.sqlite");
  await store.backup(backupFile);
  store.close();
  const inspect = new Database(databaseFile, { readonly: true });
  const tables = (inspect.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name);
  inspect.close();
  assert.deepEqual(tables, ["metadata"]);
  const copy = new Database(backupFile, { readonly: true });
  assert.equal((copy.prepare("SELECT value FROM metadata WHERE key = 'marker'").get() as { value: string }).value, "old");
  copy.close();
});

// P2-5
test("after a first 模糊 on a new word, every button previews the date that will actually be stored", async () => {
  const store = new InMemoryStudyStore({ now: () => new Date("2026-10-01T02:00:00.000Z") });
  const book = await store.createMyWordbook(ACCOUNT, { title: "Preview", words: words(1) });
  let round = (await store.startStudyRound(ACCOUNT, { wordbookId: book.id, mode: "new" }))!.round;
  round = await answer(store, ACCOUNT, round, "vague");
  const preview = round.preview!;
  assert.ok(preview);
  round = await answer(store, ACCOUNT, round, "unknown");
  while (round.queue.length) round = await answer(store, ACCOUNT, round, "know");
  const stored = (await store.listWords(ACCOUNT, book.id))![0]!.nextReviewAt;
  assert.equal(preview.unknown, stored);
  assert.equal(preview.know, stored);
});
