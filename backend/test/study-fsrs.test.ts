import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import Database from "better-sqlite3";
import { learningDayKeyOf, learningDayOf, learningDayStart } from "../src/study/learning-day.js";
import type { State } from "../src/study/ladder.js";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { StudyRoundView, StudyWordEntry, WordbookStudyPreferences } from "../src/study/types.js";

const CLIENT = "fsrs-client-1234567890";
const ANON = "fsrs-anon-client-12345678";

function entry(word: string): StudyWordEntry {
  return { word, phonetic: "", source: "user", meanings: [{ pos: "noun", definition: `${word} definition` }] };
}

function words(count: number): StudyWordEntry[] {
  return Array.from({ length: count }, (_, index) => entry(`word${String(index).padStart(2, "0")}`));
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), "vacab-fsrs-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return { directory, databaseFile: path.join(directory, "study.sqlite") };
}

async function answer(store: InMemoryStudyStore | SqliteStudyStore, round: StudyRoundView, response: "know" | "vague" | "unknown" | "mastered") {
  const result = await store.answerStudyRound(CLIENT, round.id, {
    taskId: round.queue[0]!.id,
    response,
    operationId: randomUUID(),
    revision: round.revision,
  });
  assert.equal(result.kind, "updated");
  return (result as { round: StudyRoundView }).round;
}

// --- Learning day ---

test("learning days start at 04:00 in the given zone and invert exactly", () => {
  const shanghai = "Asia/Shanghai";
  assert.equal(learningDayKeyOf(Date.parse("2026-03-01T19:59:59.000Z"), shanghai), "2026-03-01");
  assert.equal(learningDayKeyOf(Date.parse("2026-03-01T20:00:00.000Z"), shanghai), "2026-03-02");
  const day = learningDayOf(Date.parse("2026-03-02T05:00:00.000Z"), shanghai);
  assert.equal(new Date(learningDayStart(day, shanghai)).toISOString(), "2026-03-01T20:00:00.000Z");
  // Across a DST change the boundary follows local 04:00 (New York switches on 2026-03-08).
  const ny = "America/New_York";
  const before = learningDayOf(Date.parse("2026-03-07T12:00:00.000Z"), ny);
  assert.equal(new Date(learningDayStart(before, ny)).toISOString(), "2026-03-07T09:00:00.000Z");
  assert.equal(new Date(learningDayStart(before + 2, ny)).toISOString(), "2026-03-09T08:00:00.000Z");
});

test("dashboards do not depend on the server's TZ", async () => {
  const original = process.env.TZ;
  const snapshot = async (tz: string) => {
    process.env.TZ = tz;
    let clock = new Date("2026-01-01T15:30:00.000Z");
    const store = new InMemoryStudyStore({ now: () => clock });
    const book = await store.createMyWordbook(CLIENT, { title: "TZ", words: words(3) });
    const items = (await store.listWords(CLIENT, book.id))!;
    for (const [index, item] of items.entries()) {
      clock = new Date(Date.parse("2026-01-01T15:30:00.000Z") + index * 86_400_000);
      await store.recordEvent(CLIENT, { kind: "new", wordbookId: book.id, wordId: item.id, verdict: "know" });
    }
    const dashboard = (await store.getDashboard(CLIENT, book.id))!;
    return { calendar: dashboard.calendar, streak: dashboard.streakDays, week: dashboard.week, due: (await store.listWords(CLIENT, book.id))!.map((word) => word.nextReviewAt) };
  };
  try {
    const utc = await snapshot("UTC");
    assert.equal(utc.streak, 3);
    assert.deepEqual(await snapshot("America/Los_Angeles"), utc);
    assert.deepEqual(await snapshot("Pacific/Kiritimati"), utc);
  } finally {
    if (original === undefined) delete process.env.TZ; else process.env.TZ = original;
  }
});

// --- Rounds ---

test("new rounds default to one self-rating pass over a 20-word group", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(CLIENT, { title: "Group", words: words(30) });
  assert.deepEqual(book.studyPreferences?.modes.new.exerciseTypes ?? ["self-rating"], ["self-rating"]);
  const round = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  assert.equal(round.wordIds.length, 20);
  assert.equal(round.queue.length, 20);
  assert.ok(round.queue.every((task) => task.exercise === "self-rating"));
});

test("a missed card returns after three to five other cards and shows up in the mistakes list", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(CLIENT, { title: "Retry", words: words(10) });
  let round = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  const missed = round.queue[0]!.wordId;
  round = await answer(store, round, "unknown");
  const position = round.queue.findIndex((task) => task.wordId === missed);
  assert.ok(position >= 3 && position <= 5, `retry at ${position}`);
  assert.deepEqual(round.mistakes.map((mistake) => ({ wordId: mistake.wordId, verdict: mistake.verdict })), [{ wordId: missed, verdict: "unknown" }]);
  assert.equal(round.mistakes[0]?.definition, `${round.mistakes[0]?.word} definition`);
});

test("rating buttons preview the next due date of each answer", async () => {
  let clock = new Date("2026-01-01T09:00:00.000Z");
  const store = new InMemoryStudyStore({ now: () => clock });
  const book = await store.createMyWordbook(CLIENT, { title: "Preview", words: words(1) });
  const fresh = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  const preview = fresh.preview!;
  assert.equal(preview.alreadyRatedToday, false);
  assert.ok(preview.unknown && preview.vague && preview.know);
  assert.ok(Date.parse(preview.unknown!) <= Date.parse(preview.vague!));
  assert.ok(Date.parse(preview.vague!) < Date.parse(preview.know!));
  const after = await answer(store, fresh, "know");
  assert.equal(after.completedAt !== undefined, true);
  assert.equal((await store.listWords(CLIENT, book.id))![0]!.nextReviewAt, preview.know);

  clock = new Date(Date.parse(preview.know!) + 3_600_000);
  const review = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "review" }))!.round;
  const retried = await answer(store, review, "unknown");
  // The retry the same day cannot move the schedule again, and the preview says so.
  assert.equal(retried.preview?.alreadyRatedToday, true);
});

test("undo restores the round and retracts the answer's events", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(CLIENT, { title: "Undo", words: words(3) });
  const started = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  assert.equal(started.canUndo, false);
  const first = started.queue[0]!.wordId;
  const afterKnow = await answer(store, started, "know");
  assert.equal(afterKnow.canUndo, true);
  assert.equal((await store.listWords(CLIENT, book.id))!.find((word) => word.id === first)!.level, 1);
  const afterMastered = await answer(store, afterKnow, "mastered");
  const second = afterKnow.queue[0]!.wordId;
  assert.equal((await store.listWords(CLIENT, book.id))!.find((word) => word.id === second)!.level, 4);

  // A stale revision is a conflict and changes nothing.
  assert.equal((await store.undoStudyRound(CLIENT, started.id, afterKnow.revision)).kind, "conflict");

  const undoneOnce = await store.undoStudyRound(CLIENT, started.id, afterMastered.revision);
  assert.equal(undoneOnce.kind, "updated");
  const once = (undoneOnce as { round: StudyRoundView }).round;
  assert.deepEqual(once.queue.map((task) => task.id), afterKnow.queue.map((task) => task.id));
  assert.deepEqual(once.masteredWordIds, []);
  assert.equal((await store.listWords(CLIENT, book.id))!.find((word) => word.id === second)!.level, 0);
  assert.equal(once.canUndo, true);

  const undoneTwice = (await store.undoStudyRound(CLIENT, started.id, once.revision)) as { kind: string; round: StudyRoundView };
  assert.equal(undoneTwice.kind, "updated");
  assert.deepEqual(undoneTwice.round.queue.map((task) => task.id), started.queue.map((task) => task.id));
  assert.equal(undoneTwice.round.canUndo, false);
  assert.equal((await store.listWords(CLIENT, book.id))!.find((word) => word.id === first)!.level, 0);
  assert.equal((await store.getDashboard(CLIENT, book.id))!.recentActivity.length, 0);
});

test("undo survives a SQLite reopen", async (t) => {
  const files = await fixture(t);
  const store = new SqliteStudyStore(files.databaseFile);
  const book = await store.createMyWordbook(CLIENT, { title: "Undo durable", words: words(2) });
  const started = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  const answered = await answer(store, started, "unknown");
  store.close();
  const reopened = new SqliteStudyStore(files.databaseFile);
  const loaded = (await reopened.getStudyRound(CLIENT, started.id))!;
  assert.equal(loaded.canUndo, true);
  const undone = (await reopened.undoStudyRound(CLIENT, started.id, answered.revision)) as { kind: string; round: StudyRoundView };
  assert.equal(undone.kind, "updated");
  assert.deepEqual(undone.round.queue.map((task) => task.id), started.queue.map((task) => task.id));
  const db = new Database(files.databaseFile, { readonly: true });
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM study_events").get() as { count: number }).count, 0);
  db.close();
  reopened.close();
});

// --- Preferences ---

test("the old two-exercise default reads as self-rating only, while explicit choices are kept", async () => {
  const store = new InMemoryStudyStore();
  const prefs = (exerciseTypes: Array<"self-rating" | "meaning-choice">, exerciseTypesCustomized?: boolean): WordbookStudyPreferences => ({
    plan: { newWords: 20, dictation: 15, backlogReviews: 50 },
    modes: {
      new: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes, ...(exerciseTypesCustomized ? { exerciseTypesCustomized } : {}) },
      review: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes, ...(exerciseTypesCustomized ? { exerciseTypesCustomized } : {}) },
      dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false },
    },
  });
  const check = async (input: WordbookStudyPreferences, expected: string[]) => {
    const book = await store.createMyWordbook(CLIENT, { title: "Prefs", words: words(1) });
    await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: input });
    const read = (await store.getMyWordbook(CLIENT, book.id))!.studyPreferences!;
    assert.deepEqual(read.modes.new.exerciseTypes, expected);
    const round = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
    assert.deepEqual(round.exerciseTypes, expected);
  };
  await check(prefs(["self-rating", "meaning-choice"]), ["self-rating"]);
  await check(prefs(["self-rating", "meaning-choice"], true), ["self-rating", "meaning-choice"]);
  await check(prefs(["meaning-choice"]), ["meaning-choice"]);
});

// --- SQLite projection safety ---

test("the FSRS projection is rebuilt when an older release wrote events after it", async (t) => {
  const files = await fixture(t);
  const clock = new Date("2026-01-01T09:00:00.000Z");
  const store = new SqliteStudyStore(files.databaseFile, { now: () => clock });
  const book = await store.createMyWordbook(CLIENT, { title: "Rollback", words: words(2) });
  const items = (await store.listWords(CLIENT, book.id))!;
  await store.recordEvent(CLIENT, { kind: "new", wordbookId: book.id, wordId: items[0]!.id, verdict: "know" });
  store.close();

  // An older release only knows the ladder columns: it appends events, writes the ladder
  // projection and bumps the generation, but leaves FSRS columns as they were.
  const db = new Database(files.databaseFile);
  const firstRow = db.prepare("SELECT * FROM study_events LIMIT 1").get() as Record<string, unknown>;
  db.prepare(`INSERT INTO study_events (${Object.keys(firstRow).join(", ")}) VALUES (${Object.keys(firstRow).map(() => "?").join(", ")})`).run(
    ...Object.entries(firstRow).map(([key, value]) => {
      if (key === "id") return randomUUID();
      if (key === "sequence") return Number(value) + 1;
      if (key === "wordbook_word_id") return items[1]!.id;
      if (key === "word_snapshot") return items[1]!.word;
      if (key === "data_json") return JSON.stringify({ ...JSON.parse(String(value)), wordId: items[1]!.id, word: items[1]!.word });
      return value;
    }),
  );
  db.prepare("UPDATE metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = 'study_state_generation'").run();
  db.close();

  const reopened = new SqliteStudyStore(files.databaseFile, { now: () => clock });
  assert.deepEqual((await reopened.listWords(CLIENT, book.id))!.map((word) => word.level), [1, 1]);
  reopened.close();
  const inspect = new Database(files.databaseFile, { readonly: true });
  const rows = inspect.prepare("SELECT fsrs_level FROM study_states WHERE client_id = ? ORDER BY wordbook_word_id").all(CLIENT) as Array<{ fsrs_level: number }>;
  assert.deepEqual(rows.map((row) => row.fsrs_level), [1, 1]);
  const meta = Object.fromEntries((inspect.prepare("SELECT key, value FROM metadata").all() as Array<{ key: string; value: string }>).map((row) => [row.key, row.value]));
  assert.equal(meta.fsrs_projection_generation, meta.study_state_generation);
  inspect.close();
});

test("history from before the FSRS cutover keeps its ladder due dates", async (t) => {
  const files = await fixture(t);
  let clock = new Date("2026-01-01T09:00:00.000Z");
  const store = new SqliteStudyStore(files.databaseFile, { now: () => clock });
  const book = await store.createMyWordbook(CLIENT, { title: "Cutover", words: words(1) });
  const wordId = (await store.listWords(CLIENT, book.id))![0]!.id;
  await store.recordEvent(CLIENT, { kind: "new", wordbookId: book.id, wordId, verdict: "know" });
  store.close();
  // Pretend that event was written by the ladder release: move the cutover after it.
  const db = new Database(files.databaseFile);
  db.prepare("UPDATE metadata SET value = ? WHERE key = 'fsrs_cutover_at'").run("2026-01-01T10:00:00.000Z");
  db.prepare("UPDATE metadata SET value = '-1' WHERE key = 'fsrs_projection_generation'").run();
  const ladderDue = (db.prepare("SELECT next_review_at FROM study_states").get() as { next_review_at: string }).next_review_at;
  db.close();
  assert.equal(ladderDue, "2026-01-02T09:00:00.000Z");

  clock = new Date("2026-01-01T12:00:00.000Z");
  const reopened = new SqliteStudyStore(files.databaseFile, { now: () => clock });
  const word = (await reopened.listWords(CLIENT, book.id))![0]!;
  // Due on the learning day of the ladder's due instant, not later: no sudden pile-up or gap.
  assert.equal(word.nextReviewAt, "2026-01-01T20:00:00.000Z");
  assert.equal(word.level, 1);
  reopened.close();
});

class SaveCountingStore extends SqliteStudyStore {
  saves = 0;
  protected override async save(state: State, previous?: State): Promise<void> {
    this.saves += 1;
    await super.save(state, previous);
  }
}

test("signing in from a fresh browser skips the full merge when the anonymous client holds nothing", async (t) => {
  const files = await fixture(t);
  const store = new SaveCountingStore(files.databaseFile);
  await store.createMyWordbook(CLIENT, { title: "Account book", words: words(1) });
  await store.updateStudySettings(CLIENT, { pronunciation: { accent: "us" } });
  await store.updateStudySettings(ANON, { pronunciation: { accent: "gb" } });
  const saves = store.saves;
  await store.mergeClients("never-seen-client-1234567", CLIENT);
  await store.mergeClients(ANON, CLIENT);
  assert.equal(store.saves, saves);
  assert.equal((await store.getStudySettings(CLIENT))?.pronunciation.accent, "us");

  // Real anonymous work still goes through the full merge.
  await store.createMyWordbook(ANON, { title: "Anonymous book", words: words(1) });
  await store.mergeClients(ANON, CLIENT);
  assert.ok(store.saves > saves);
  assert.deepEqual((await store.listMyWordbooks(CLIENT, false)).map((book) => book.title).sort(), ["Account book", "Anonymous book"]);
  store.close();
});
