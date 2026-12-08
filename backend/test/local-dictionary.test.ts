import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { FallbackDictionaryProvider } from "../src/providers/fallback-dictionary.js";
import { SqliteLocalDictionaryProvider } from "../src/providers/local-dictionary.js";
import type { WordProvider } from "../src/words/types.js";

const directory = await mkdtemp(resolve(tmpdir(), "vacab-local-dict-"));
const file = resolve(directory, "dictionary.sqlite");
const db = new Database(file);
db.exec(`
  CREATE TABLE dictionary_entries(lemma TEXT PRIMARY KEY, phonetic TEXT NOT NULL, zh_meaning TEXT, tags TEXT, bnc INTEGER, frq INTEGER);
  CREATE TABLE dictionary_meanings(id INTEGER PRIMARY KEY, lemma TEXT, pos TEXT, definition TEXT, example TEXT, source_record_id TEXT, sort_order INTEGER);
  INSERT INTO dictionary_entries VALUES ('resilient', 'rɪˈzɪliənt', '有韧性的', 'ielts', 1, 1);
  INSERT INTO dictionary_entries VALUES ('longtail', '', '长尾', '', NULL, NULL);
  INSERT INTO dictionary_entries VALUES ('resilience', '', '恢复力', '', 2, 2);
  INSERT INTO dictionary_entries VALUES ('irresilient', '', '无弹性的', '', 3, 3);
  INSERT INTO dictionary_entries VALUES ('a lot of', '', '许多\n大量的', '', 4, 4);
  INSERT INTO dictionary_meanings VALUES (1, 'resilient', 'a', 'recovering readily from adversity', 'a resilient learner', 'fixture:1', 1);
  INSERT INTO dictionary_meanings VALUES (2, 'a lot of', 'phrase', 'a large amount or number of', 'a lot of time', 'fixture:2', 2);
`);
db.close();
after(async () => { await rm(directory, { recursive: true, force: true }); });

test("local dictionary exposes bilingual data and provenance", async () => {
  const provider = new SqliteLocalDictionaryProvider(file);
  const entry = await provider.lookup("Resilient");
  assert.equal(entry?.zhMeaning, "有韧性的");
  assert.equal(entry?.meanings[0]?.definition, "recovering readily from adversity");
  assert.deepEqual(entry?.availableLanguages, ["zh", "en"]);
  assert.deepEqual(entry?.sources?.map((source) => source.id), ["open_english_wordnet", "ecdict"]);
  provider.close();
});

test("remote fallback runs only when local English is missing and keeps local Chinese", async () => {
  let calls = 0;
  const remote: WordProvider = { async lookup(word) { calls += 1; return { word, phonetic: "/x/", meanings: [{ pos: "noun", definition: "remote definition" }], source: "backend" }; } };
  const local = new SqliteLocalDictionaryProvider(file);
  const provider = new FallbackDictionaryProvider(local, remote);
  assert.equal((await provider.lookup("resilient"))?.meanings[0]?.definition, "recovering readily from adversity");
  assert.equal(calls, 0);
  const fallback = await provider.lookup("longtail");
  assert.equal(calls, 1);
  assert.equal(fallback?.zhMeaning, "长尾");
  assert.equal(fallback?.meanings[0]?.definition, "remote definition");
  assert.deepEqual(fallback?.availableLanguages, ["zh", "en"]);
  local.close();
});

test("remote fallback opens a short circuit after an outage", async () => {
  let calls = 0;
  let now = 1_000;
  let available = false;
  const remote: WordProvider = {
    async lookup(word) {
      calls += 1;
      if (!available) throw new Error("remote unavailable");
      return { word, phonetic: "/x/", meanings: [{ pos: "noun", definition: "remote definition" }], source: "backend" };
    },
  };
  const local = new SqliteLocalDictionaryProvider(file);
  const provider = new FallbackDictionaryProvider(local, remote, true, {
    remoteFailureCooldownMs: 500,
    now: () => now,
  });

  await assert.rejects(provider.lookup("missing-one"), /remote unavailable/);
  await assert.rejects(provider.lookup("missing-two"), /remote unavailable/);
  assert.equal(calls, 1);

  now += 500;
  available = true;
  assert.equal((await provider.lookup("missing-three"))?.meanings[0]?.definition, "remote definition");
  assert.equal(calls, 2);
  local.close();
});

test("local dictionary looks up phrases and ranks exact, prefix, then contains suggestions", async () => {
  const provider = new SqliteLocalDictionaryProvider(file);
  const phrase = await provider.lookup("  A   LOT OF ");
  assert.equal(phrase?.word, "a lot of");
  assert.equal(phrase?.meanings[0]?.definition, "a large amount or number of");
  assert.equal(phrase?.zhMeaning, "许多\n大量的");

  assert.deepEqual(await provider.suggest("res", 3), [
    { word: "resilient", zhMeaning: "有韧性的", kind: "word" },
    { word: "resilience", zhMeaning: "恢复力", kind: "word" },
    { word: "irresilient", zhMeaning: "无弹性的", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("a lot", 1), [
    { word: "a lot of", zhMeaning: "许多", kind: "phrase" },
  ]);
  assert.deepEqual(await provider.suggest("许多", 8), [
    { word: "a lot of", zhMeaning: "许多", kind: "phrase" },
  ]);
  assert.deepEqual(await provider.suggest("恢复", 8), [
    { word: "resilience", zhMeaning: "恢复力", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("水", 8), []);
  provider.close();
});

test("indexed v6 dictionary serves prefix, contains, and Chinese suggestions without full table scans", async () => {
  const indexedFile = resolve(directory, "dictionary-v6.sqlite");
  const indexedDb = new Database(indexedFile);
  indexedDb.exec(`
    CREATE TABLE dictionary_entries(lemma TEXT PRIMARY KEY, phonetic TEXT NOT NULL DEFAULT '', zh_meaning TEXT, tags TEXT NOT NULL DEFAULT '', bnc INTEGER, frq INTEGER);
    CREATE TABLE dictionary_meanings(id INTEGER PRIMARY KEY, lemma TEXT, pos TEXT, definition TEXT, example TEXT, source_record_id TEXT, source_id TEXT, sort_order INTEGER);
    CREATE TABLE dictionary_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO dictionary_entries VALUES ('res', '', '保留', '', 10, 10);
    INSERT INTO dictionary_entries VALUES ('resilient', 'rɪˈzɪliənt', '有韧性的；能迅速恢复的', 'ielts', 1, 1);
    INSERT INTO dictionary_entries VALUES ('resilience', '', '恢复力；弹性', '', 2, 2);
    INSERT INTO dictionary_entries VALUES ('irresilient', '', '无弹性的', '', 3, 3);
    INSERT INTO dictionary_entries VALUES ('a lot of', '', '许多\n大量的', '', 4, 4);
    INSERT INTO dictionary_entries VALUES ('abandon', '', 'vt. 放弃, 抛弃', '', 1, 1);
    CREATE INDEX dictionary_entries_prefix2_rank_idx ON dictionary_entries(
      substr(lemma, 1, 2),
      COALESCE(frq, 999999999),
      COALESCE(bnc, 999999999),
      length(lemma),
      lemma
    );
    CREATE VIRTUAL TABLE dictionary_lemma_fts USING fts5(
      lemma,
      content='dictionary_entries',
      content_rowid='rowid',
      detail='none',
      tokenize='trigram'
    );
    INSERT INTO dictionary_lemma_fts(dictionary_lemma_fts) VALUES('rebuild');
    CREATE VIRTUAL TABLE dictionary_zh_fts USING fts5(
      bigrams,
      content='',
      detail='none',
      tokenize='unicode61'
    );
  `);
  const insZh = indexedDb.prepare("INSERT INTO dictionary_zh_fts(rowid, bigrams) VALUES (?, ?)");
  for (const row of indexedDb.prepare("SELECT rowid, zh_meaning FROM dictionary_entries WHERE zh_meaning IS NOT NULL").all() as Array<{ rowid: number; zh_meaning: string }>) {
    const bgs: string[] = [];
    for (const m of row.zh_meaning.matchAll(/[\p{Script=Han}]{2,}/gu)) {
      for (let i = 0; i < m[0].length - 1; i += 1) bgs.push(m[0].slice(i, i + 2));
    }
    if (bgs.length) insZh.run(row.rowid, [...new Set(bgs)].join(" "));
  }

  const prefixPlan = indexedDb.prepare(`
    EXPLAIN QUERY PLAN
    SELECT lemma, zh_meaning FROM dictionary_entries
    WHERE substr(lemma, 1, 2) = ? AND lemma >= ? AND lemma < ? AND lemma <> ?
    ORDER BY COALESCE(frq, 999999999), COALESCE(bnc, 999999999), length(lemma), lemma
    LIMIT 8
  `).all("re", "re", "re\uffff", "re") as Array<{ detail: string }>;
  assert.equal(prefixPlan.some((step) => step.detail.includes("dictionary_entries_prefix2_rank_idx")), true);
  assert.equal(prefixPlan.some((step) => step.detail.includes("TEMP B-TREE")), false);

  const zhPlan = indexedDb.prepare(`
    EXPLAIN QUERY PLAN
    SELECT d.lemma, d.zh_meaning FROM dictionary_zh_fts f
    JOIN dictionary_entries d ON d.rowid = f.rowid
    WHERE dictionary_zh_fts MATCH ? AND instr(d.zh_meaning, ?) > 0
    LIMIT 8
  `).all('"放弃"', "放弃") as Array<{ detail: string }>;
  assert.equal(zhPlan.some((step) => step.detail.includes("SCAN dictionary_entries")), false);
  indexedDb.close();

  const provider = new SqliteLocalDictionaryProvider(indexedFile);
  assert.deepEqual(await provider.suggest("res", 4), [
    { word: "res", zhMeaning: "保留", kind: "word" },
    { word: "resilient", zhMeaning: "有韧性的；能迅速恢复的", kind: "word" },
    { word: "resilience", zhMeaning: "恢复力；弹性", kind: "word" },
    { word: "irresilient", zhMeaning: "无弹性的", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("sili", 4), [
    { word: "resilient", zhMeaning: "有韧性的；能迅速恢复的", kind: "word" },
    { word: "resilience", zhMeaning: "恢复力；弹性", kind: "word" },
    { word: "irresilient", zhMeaning: "无弹性的", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("放弃", 8), [
    { word: "abandon", zhMeaning: "vt. 放弃, 抛弃", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("恢复力", 8), [
    { word: "resilience", zhMeaning: "恢复力；弹性", kind: "word" },
  ]);
  assert.deepEqual(await provider.suggest("水", 8), []);
  assert.deepEqual(await provider.suggest("放 弃", 8), []);
  // Second call hits LRU cache with identical results.
  assert.deepEqual(await provider.suggest("放弃", 8), [
    { word: "abandon", zhMeaning: "vt. 放弃, 抛弃", kind: "word" },
  ]);
  provider.close();
});
