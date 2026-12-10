import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { isMostlyAlphabetical, orderNewWords, pickNewWords } from "../src/study/new-word-order.js";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { NewWordOrder, StudyStore, WordbookStudyPreferences } from "../src/study/types.js";
import { parseWordbookStudyPreferences } from "../src/study/validation.js";

const CLIENT = "new-word-order-client-0001";
const ALPHABETICAL = Array.from({ length: 40 }, (_, index) => `w${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`);
// Frequency-ordered, like the CET-6 / 考研 lists: not A–Z.
const BY_FREQUENCY = ["trade", "deal", "hike", "action", "paragraph", "influence", "intellectual", "political", "economy", "argue",
  "budget", "crisis", "afford", "decline", "growth", "notion", "theory", "assume", "boost", "client", "vary", "yield", "zone", "label"];

function preferences(newWordOrder?: NewWordOrder): WordbookStudyPreferences {
  const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating" as const] };
  return {
    plan: { newWords: 10, dictation: 0, backlogReviews: 0, groupSize: 10, ...(newWordOrder ? { newWordOrder } : {}) },
    modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
  };
}

async function firstWords(store: StudyStore, words: string[], order?: NewWordOrder): Promise<string[]> {
  const book = await store.createMyWordbook(CLIENT, {
    title: `Order ${order ?? "auto"} ${words[0]}`,
    words: words.map((word) => ({ word, phonetic: "", source: "user" as const, meanings: [{ pos: "noun", definition: `${word} meaning` }] })),
  });
  await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences(order) });
  const started = await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" });
  assert(started);
  const byId = new Map((started.round.words ?? []).map((item) => [item.id, item.word]));
  return started.round.wordIds.map((id) => byId.get(id)!);
}

test("A–Z detection needs a real list, mostly in order", () => {
  assert.equal(isMostlyAlphabetical(ALPHABETICAL), true);
  assert.equal(isMostlyAlphabetical(BY_FREQUENCY), false);
  assert.equal(isMostlyAlphabetical(ALPHABETICAL.slice(0, 10)), false, "short lists keep their order");
});

test("shuffling is stable and keeps every word exactly once", () => {
  const words = ALPHABETICAL.map((word, index) => ({ id: `id-${index}`, word }));
  const once = orderNewWords(words, true);
  assert.deepEqual(orderNewWords(words, true), once);
  assert.notDeepEqual(once.map((word) => word.word), ALPHABETICAL);
  assert.deepEqual(once.map((word) => word.word).sort(), [...ALPHABETICAL].sort());
  assert.deepEqual(orderNewWords(words, false), words);
});

test("picking a group equals taking the head of the full order", () => {
  const words = Array.from({ length: 500 }, (_, index) => ({ id: `id-${index}`, word: `w${index}` }));
  for (const limit of [0, 1, 5, 20, 100, 499, 500, 600]) {
    assert.deepEqual(pickNewWords(words, true, limit), orderNewWords(words, true).slice(0, limit), `shuffled, limit ${limit}`);
    assert.deepEqual(pickNewWords(words, false, limit), words.slice(0, limit), `book order, limit ${limit}`);
  }
});

for (const [name, open] of [
  ["memory", async () => ({ store: new InMemoryStudyStore() as StudyStore, close: async () => {} })],
  ["sqlite", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "vacab-order-"));
    const store = new SqliteStudyStore(path.join(directory, "study.sqlite"));
    return { store: store as StudyStore, close: async () => { store.close(); await rm(directory, { recursive: true, force: true }); } };
  }],
] as const) {
  test(`${name} store: A–Z books are dealt shuffled by default, other books and "book" keep book order`, async () => {
    const { store, close } = await open();
    try {
      const auto = await firstWords(store, ALPHABETICAL);
      assert.equal(auto.length, 10);
      assert.notDeepEqual(auto, ALPHABETICAL.slice(0, 10), "an A–Z book does not start at a, ab, abc…");
      assert.deepEqual(await firstWords(store, ALPHABETICAL, "book"), ALPHABETICAL.slice(0, 10));
      assert.deepEqual(await firstWords(store, BY_FREQUENCY), BY_FREQUENCY.slice(0, 10));
      assert.notDeepEqual(await firstWords(store, BY_FREQUENCY, "shuffled"), BY_FREQUENCY.slice(0, 10));
    } finally {
      await close();
    }
  });
}

test("study preferences accept the two orders and reject anything else", () => {
  const base = preferences();
  assert.equal(parseWordbookStudyPreferences(base)?.plan.newWordOrder, undefined);
  assert.equal(parseWordbookStudyPreferences(preferences("shuffled"))?.plan.newWordOrder, "shuffled");
  assert.equal(parseWordbookStudyPreferences(preferences("book"))?.plan.newWordOrder, "book");
  assert.equal(parseWordbookStudyPreferences({ ...base, plan: { ...base.plan, newWordOrder: "random" } }), null);
});
