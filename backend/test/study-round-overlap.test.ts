import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { StudyRoundView, StudyStore, WordbookStudyPreferences } from "../src/study/types.js";

const CLIENT = "round-overlap-client-0001";
// A–Z, at least 20 words: the default ("automatic") order deals them shuffled.
const WORDS = Array.from({ length: 30 }, (_, index) => `w${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`);
// Later the same evening: the old round (kept alive 24 h after its last answer) is still open.
const LATER = 20 * 60 * 60 * 1000;

function preferences(): WordbookStudyPreferences {
  const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating" as const] };
  return {
    plan: { newWords: 5, dictation: 0, backlogReviews: 0, groupSize: 5 },
    modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
  };
}

type Opened = { store: StudyStore; close: () => Promise<void> };
const stores = [
  ["memory", async (now: () => Date): Promise<Opened> => ({ store: new InMemoryStudyStore({ now }), close: async () => {} })],
  ["sqlite", async (now: () => Date): Promise<Opened> => {
    const directory = await mkdtemp(path.join(tmpdir(), "vacab-overlap-"));
    const store = new SqliteStudyStore(path.join(directory, "study.sqlite"), { now });
    return { store, close: async () => { store.close(); await rm(directory, { recursive: true, force: true }); } };
  }],
] as const;

async function setup(open: (now: () => Date) => Promise<Opened>) {
  const clock = { at: Date.parse("2026-12-10T03:30:00Z") };
  const opened = await open(() => new Date(clock.at));
  const { store } = opened;
  await store.updateStudySettings(CLIENT, { timeZone: "UTC" });
  const book = await store.createMyWordbook(CLIENT, {
    title: "Overlap",
    words: WORDS.map((word) => ({ word, phonetic: "", source: "user" as const, meanings: [{ pos: "noun", definition: `${word} meaning` }] })),
  });
  await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences() });
  return { ...opened, clock, bookId: book.id };
}

async function answerAll(store: StudyStore, start: StudyRoundView, response: "know" | "unknown" = "know"): Promise<StudyRoundView> {
  let round = start;
  while (round.queue.length) {
    const task = round.queue[0]!;
    const answered = await store.answerStudyRound(CLIENT, round.id, { taskId: task.id, response, operationId: `op-${task.id}`, revision: round.revision });
    assert.equal(answered.kind, "updated");
    round = (answered as { round: StudyRoundView }).round;
    response = "know";
  }
  return round;
}

for (const [name, open] of stores) {
  test(`${name}: a new learning day never deals the words still queued in an unfinished ahead round`, async () => {
    const { store, close, clock, bookId } = await setup(open);
    try {
      const standard = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new" });
      assert(standard);
      await answerAll(store, standard.round);
      const ahead = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(ahead);
      assert.equal(ahead.round.wordIds.length, 5);

      clock.at += 60 * 60 * 1000; // 04:30: the next learning day
      const nextDay = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new" });
      assert(nextDay);
      assert.equal(nextDay.resumed, false);
      assert.equal(nextDay.round.wordIds.length, 5);
      assert.ok(nextDay.round.wordIds.every((id) => !ahead.round.wordIds.includes(id)), "the daily round must not repeat the ahead round's words");
      await answerAll(store, nextDay.round);

      const resumed = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(resumed);
      assert.equal(resumed.resumed, true);
      assert.deepEqual(resumed.round.queue.map((task) => task.wordId), ahead.round.queue.map((task) => task.wordId));
      const finished = await answerAll(store, resumed.round);
      assert.equal(finished.completedWordIds.length, 5);
      const dashboard = await store.getDashboard(CLIENT, bookId);
      assert.equal(dashboard?.todayPlan.new.completed, 10, "the ahead words were new, so they count too");
    } finally {
      await close();
    }
  });

  test(`${name}: an old round stops dealing a word that was learned elsewhere and cannot rewrite its schedule`, async () => {
    const { store, close, clock, bookId } = await setup(open);
    try {
      const standard = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new" });
      assert(standard);
      await answerAll(store, standard.round);
      const ahead = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(ahead);
      const [stale, other] = ahead.round.queue.map((task) => task.wordId);
      assert(stale && other);

      // The overlap the old selection could create: the same word learned in another round on the next day.
      clock.at += 60 * 60 * 1000;
      assert(await store.recordEvent(CLIENT, { kind: "new", wordbookId: bookId, wordId: stale, verdict: "know" }));
      const dueBefore = (await store.listWords(CLIENT, bookId))!.find((word) => word.id === stale)!.nextReviewAt;
      assert.ok(dueBefore);

      // A client still showing the old queue answers that word: refused, its tasks leave the round.
      clock.at += LATER;
      const task = ahead.round.queue[0]!;
      assert.equal(task.wordId, stale);
      const answered = await store.answerStudyRound(CLIENT, ahead.round.id, { taskId: task.id, response: "unknown", operationId: "op-stale", revision: ahead.round.revision });
      assert.equal(answered.kind, "conflict");
      const round = (answered as { round: StudyRoundView }).round;
      assert.ok(round.queue.every((item) => item.wordId !== stale));
      assert.ok(!round.wordIds.includes(stale));
      assert.equal(round.queue[0]?.wordId, other);
      const after = (await store.listWords(CLIENT, bookId))!.find((word) => word.id === stale)!;
      assert.equal(after.nextReviewAt, dueBefore, "the schedule from the real first learning stays");

      // The rest of the round still works, and reopening it resumes without the stale word.
      const resumed = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(resumed?.resumed);
      assert.equal(resumed.round.id, ahead.round.id);
      assert.ok(resumed.round.queue.every((item) => item.wordId !== stale));
      const finished = await answerAll(store, resumed.round);
      assert.equal(finished.completedWordIds.length, 4);
    } finally {
      await close();
    }
  });

  test(`${name}: resuming drops words learned elsewhere, and a round left empty is replaced`, async () => {
    const { store, close, bookId } = await setup(open);
    try {
      const standard = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new" });
      assert(standard);
      await answerAll(store, standard.round);
      const ahead = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(ahead);
      for (const wordId of ahead.round.wordIds.slice(0, 2)) {
        assert(await store.recordEvent(CLIENT, { kind: "new", wordbookId: bookId, wordId, verdict: "know" }));
      }
      const resumed = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(resumed?.resumed);
      assert.deepEqual(resumed.round.wordIds, ahead.round.wordIds.slice(2));
      assert.equal(resumed.round.revision, ahead.round.revision + 1, "pruning is a new revision for other windows");

      for (const wordId of ahead.round.wordIds.slice(2)) {
        assert(await store.recordEvent(CLIENT, { kind: "new", wordbookId: bookId, wordId, verdict: "know" }));
      }
      const replaced = await store.startStudyRound(CLIENT, { wordbookId: bookId, mode: "new", scope: "ahead" });
      assert(replaced);
      assert.equal(replaced.resumed, false);
      assert.notEqual(replaced.round.id, ahead.round.id);
      assert.ok(replaced.round.wordIds.every((id) => !ahead.round.wordIds.includes(id)));
    } finally {
      await close();
    }
  });
}
