import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { SqliteStudyStore } from "../src/study/sqlite-store.js";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { StudyRoundSyncOperation, StudyRoundView, StudyStore, WordbookStudyPreferences } from "../src/study/types.js";

const CLIENT = "round-sync-client-0001";

function entry(word: string) {
  return {
    word,
    phonetic: "",
    source: "user" as const,
    meanings: [{ pos: "verb", definition: `${word} definition` }],
    zhMeaning: `${word} 中文释义`,
    zhMeaningSource: "user" as const,
  };
}

function preferences(exerciseTypes: Array<"self-rating" | "meaning-choice"> = ["self-rating"]): WordbookStudyPreferences {
  return {
    plan: { newWords: 20, dictation: 0, backlogReviews: 0 },
    modes: {
      new: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes },
      review: { meaningPreference: "zh", showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes },
      dictation: {
        meaningPreference: "zh",
        showExamples: true,
        showPhonetic: false,
        autoPlayAudio: false,
        underlineMistakes: true,
        showMeaning: true,
        showCharacterMask: false,
      },
    },
  };
}

const WORDS = ["anchor", "beacon", "candid", "dwell", "eager", "fathom", "gleam", "hollow"];

async function startRound(store: StudyStore, exerciseTypes?: Array<"self-rating" | "meaning-choice">) {
  const book = await store.createMyWordbook(CLIENT, { title: "Sync", words: WORDS.map(entry) });
  await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences(exerciseTypes) });
  const started = await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" });
  assert(started);
  return { book, round: started.round };
}

/** Mirror of the server's retry placement (3-5 cards later, by FNV-1a of the retry id). */
function retryOffset(taskId: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < taskId.length; index += 1) {
    result ^= taskId.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return 3 + ((result >>> 0) % 3);
}

function answer(round: { queue: StudyRoundView["queue"]; revision: number }, response: "know" | "unknown" | "vague" | "mastered", retryTaskId?: string): Extract<StudyRoundSyncOperation, { type: "answer" }> {
  return {
    type: "answer",
    taskId: round.queue[0]!.id,
    response,
    operationId: randomUUID(),
    revision: round.revision,
    ...(retryTaskId ? { retryTaskId } : {}),
  };
}

/** Client-side prediction used by these tests: enough of the round transition to chain operations. */
function predict(round: { queue: StudyRoundView["queue"]; revision: number }, op: StudyRoundSyncOperation) {
  assert.equal(op.type, "answer");
  const queue = round.queue.slice(1);
  if (op.type === "answer" && (op.response === "unknown" || op.response === "vague")) {
    const retry = { ...round.queue[0]!, id: op.retryTaskId! };
    queue.splice(Math.min(queue.length, retryOffset(retry.id)), 0, retry);
  }
  return { queue, revision: round.revision + 1 };
}

test("a sync batch applies answers in order in one call and uses client-named retry cards", async () => {
  const store = new InMemoryStudyStore();
  const { book, round } = await startRound(store);
  assert.equal(round.words?.length, WORDS.length, "start returns every queued word for offline advance");
  assert.equal(Object.keys(round.previews ?? {}).length, WORDS.length);

  const operations: StudyRoundSyncOperation[] = [];
  let local: { queue: StudyRoundView["queue"]; revision: number } = { queue: round.queue, revision: round.revision };
  for (const response of ["know", "unknown", "know", "vague", "know"] as const) {
    const op = answer(local, response, response === "know" ? undefined : randomUUID());
    operations.push(op);
    local = predict(local, op);
  }
  const result = await store.syncStudyRound(CLIENT, round.id, operations);
  assert.equal(result.kind, "updated");
  assert(result.kind === "updated");
  assert.equal(result.applied, operations.length);
  assert.equal(result.round.revision, round.revision + operations.length);
  assert.deepEqual(result.round.queue.map((task) => task.id), local.queue.map((task) => task.id), "server queue equals the client prediction");
  assert.equal(result.round.words, undefined, "mutation responses stay compact");
  assert.equal(result.round.completedWordIds.length, 3);
  const words = await store.listWords(CLIENT, book.id);
  assert.equal(words!.filter((word) => word.level > 0).length, 3);

  // A resent batch (lost response) is a no-op.
  const replay = await store.syncStudyRound(CLIENT, round.id, operations);
  assert.equal(replay.kind, "updated");
  assert(replay.kind === "updated");
  assert.equal(replay.applied, operations.length);
  assert.equal(replay.round.revision, result.round.revision);
  assert.deepEqual(replay.round.queue, result.round.queue);
  const profile = await store.getDashboard(CLIENT, book.id);
  assert(profile);
});

test("a conflicting operation stops the batch but keeps the operations before it", async () => {
  const store = new InMemoryStudyStore();
  const { round } = await startRound(store);
  const first = answer(round, "know");
  const stale: StudyRoundSyncOperation = { ...answer(round, "know"), taskId: round.queue[1]!.id, revision: round.revision + 5 };
  const result = await store.syncStudyRound(CLIENT, round.id, [first, stale]);
  assert.equal(result.kind, "conflict");
  assert(result.kind === "conflict");
  assert.equal(result.applied, 1);
  assert.equal(result.round.revision, round.revision + 1);
  assert.equal(result.round.queue[0]!.id, round.queue[1]!.id);

  const missing = await store.syncStudyRound(CLIENT, randomUUID(), [first]);
  assert.deepEqual(missing, { kind: "not-found", applied: 0 });
});

test("queued undo operations retract events once, even when the batch is resent", async () => {
  const store = new InMemoryStudyStore();
  const { book, round } = await startRound(store);
  const known = answer(round, "know");
  const afterKnown = predict(round, known);
  const undo: StudyRoundSyncOperation = { type: "undo", operationId: randomUUID(), revision: afterKnown.revision };
  const result = await store.syncStudyRound(CLIENT, round.id, [known, undo]);
  assert.equal(result.kind, "updated");
  assert(result.kind === "updated");
  assert.equal(result.applied, 2);
  assert.equal(result.round.revision, round.revision + 2);
  assert.equal(result.round.queue[0]!.id, round.queue[0]!.id, "undo restores the first card");
  assert.deepEqual(result.round.completedWordIds, []);
  assert.equal((await store.listWords(CLIENT, book.id))!.filter((word) => word.level > 0).length, 0);

  const replay = await store.syncStudyRound(CLIENT, round.id, [known, undo]);
  assert.equal(replay.kind, "updated");
  assert(replay.kind === "updated");
  assert.equal(replay.round.revision, result.round.revision, "neither the answer nor the undo is applied twice");
  assert.equal((await store.listWords(CLIENT, book.id))!.filter((word) => word.level > 0).length, 0);

  // Re-answering after the undo is a new operation and counts once.
  const again = await store.syncStudyRound(CLIENT, round.id, [answer(result.round, "know")]);
  assert.equal(again.kind, "updated");
  assert.equal((await store.listWords(CLIENT, book.id))!.filter((word) => word.level > 0).length, 1);
});

test("replaying the operation that finished a round is not reported as missing", async () => {
  const store = new InMemoryStudyStore();
  const book = await store.createMyWordbook(CLIENT, { title: "One", words: [entry("solo")] });
  await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences() });
  const round = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
  const op = answer(round, "know");
  const done = await store.syncStudyRound(CLIENT, round.id, [op]);
  assert(done.kind === "updated");
  assert(done.round.completedAt);
  const replay = await store.syncStudyRound(CLIENT, round.id, [op]);
  assert.equal(replay.kind, "updated");
  // A new answer on a finished round is still refused.
  const late = await store.syncStudyRound(CLIENT, round.id, [{ ...op, operationId: randomUUID() }]);
  assert.equal(late.kind, "not-found");
});

test("meaning-choice options can be prefetched for later and not-yet-synced retry cards", async () => {
  const store = new InMemoryStudyStore();
  const { round } = await startRound(store, ["meaning-choice"]);
  const later = round.queue[2]!;
  const options = await store.getStudyRoundTaskOptions(CLIENT, round.id, later.id, "zh");
  assert.equal(options?.taskId, later.id);
  assert.equal(options?.wordId, later.wordId);
  assert.ok((options?.options.length ?? 0) >= 2);
  const unsynced = randomUUID();
  const viaWord = await store.getStudyRoundTaskOptions(CLIENT, round.id, unsynced, "zh", later.wordId);
  assert.deepEqual(viaWord?.options.map((option) => option.word).sort(), options?.options.map((option) => option.word).sort());
  assert.equal(await store.getStudyRoundTaskOptions(CLIENT, round.id, unsynced, "zh"), null);
  assert.equal(await store.getStudyRoundTaskOptions(CLIENT, round.id, unsynced, "zh", randomUUID()), null);
});

test("SQLite persists synced batches, undo rewrites, and appended operation ids across reopen", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "vacab-round-sync-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const file = path.join(directory, "study.sqlite");
  const store = new SqliteStudyStore(file);
  const { book, round } = await startRound(store);
  let local: { queue: StudyRoundView["queue"]; revision: number } = { queue: round.queue, revision: round.revision };
  const ops: StudyRoundSyncOperation[] = [];
  for (const response of ["unknown", "know", "know"] as const) {
    const op = answer(local, response, response === "unknown" ? randomUUID() : undefined);
    ops.push(op);
    local = predict(local, op);
  }
  const first = await store.syncStudyRound(CLIENT, round.id, ops);
  assert(first.kind === "updated");
  const undo: StudyRoundSyncOperation = { type: "undo", operationId: randomUUID(), revision: first.round.revision };
  const second = await store.syncStudyRound(CLIENT, round.id, [undo]);
  assert(second.kind === "updated");
  const third = await store.syncStudyRound(CLIENT, round.id, [answer(second.round, "vague", randomUUID())]);
  assert(third.kind === "updated");
  store.close();

  const reopened = new SqliteStudyStore(file);
  const loaded = await reopened.getStudyRound(CLIENT, round.id);
  assert(loaded);
  assert.equal(loaded.revision, third.round.revision);
  assert.deepEqual(loaded.queue, third.round.queue);
  assert.deepEqual(loaded.completedWordIds, third.round.completedWordIds);
  assert.deepEqual(loaded.vagueWordIds, third.round.vagueWordIds);
  assert.deepEqual(loaded.unknownWordIds, third.round.unknownWordIds);
  assert.deepEqual(loaded.processedOperationIds, third.round.processedOperationIds);
  assert.equal(loaded.processedOperationIds.length, 5);
  // The whole batch is idempotent after reopening too.
  const replay = await reopened.syncStudyRound(CLIENT, round.id, ops);
  assert(replay.kind === "updated");
  assert.equal(replay.round.revision, third.round.revision);
  assert.equal((await reopened.listWords(CLIENT, book.id))!.filter((word) => word.level > 0).length, 1);
  reopened.close();
});

test("the sync endpoint validates batches and reports applied counts", async () => {
  const store = new InMemoryStudyStore();
  const http: Server = createApp({ studyStore: store }).listen(0);
  await new Promise<void>((resolve) => http.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  try {
    const { round } = await startRound(store);
    const headers = { "content-type": "application/json", "x-vocab-client-id": CLIENT };
    const post = async (body: unknown) => await fetch(`${baseUrl}/api/study/rounds/${round.id}/sync`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await post({ operations: [] })).status, 400);
    const op = answer(round, "know");
    assert.equal((await post({ operations: [op, op] })).status, 400, "duplicate operation ids are rejected");
    assert.equal((await post({ operations: [{ ...op, retryTaskId: "nope" }] })).status, 400);
    const ok = await post({ operations: [op] });
    assert.equal(ok.status, 200);
    const body = await ok.json() as { applied: number; round: StudyRoundView };
    assert.equal(body.applied, 1);
    assert.equal(body.round.revision, round.revision + 1);
    const conflict = await post({ operations: [{ ...answer(round, "know"), operationId: randomUUID() }] });
    assert.equal(conflict.status, 409);
    const conflictBody = await conflict.json() as { applied: number; round: StudyRoundView; error: { code: string } };
    assert.equal(conflictBody.applied, 0);
    assert.equal(conflictBody.error.code, "STUDY_ROUND_CONFLICT");
    assert.equal(conflictBody.round.revision, round.revision + 1);
    const missing = await fetch(`${baseUrl}/api/study/rounds/${randomUUID()}/sync`, { method: "POST", headers, body: JSON.stringify({ operations: [{ ...op, operationId: randomUUID() }] }) });
    assert.equal(missing.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
  }
});

test("queued answers keep their real time, clamped to the round start, the word's history and now", async () => {
  let clock = Date.parse("2026-08-02T10:00:00.000Z");
  const store = new InMemoryStudyStore({ now: () => new Date(clock) });
  const { book, round } = await startRound(store);
  // The learner answers offline; the batch only reaches the server two hours later.
  clock = Date.parse("2026-08-02T12:00:00.000Z");
  let local: { queue: StudyRoundView["queue"]; revision: number } = { queue: round.queue, revision: round.revision };
  const thirdWordId = round.queue[2]!.wordId;
  await store.recordEvent(CLIENT, { kind: "dictation", wordbookId: book.id, wordId: thirdWordId, correct: true });
  const ops: StudyRoundSyncOperation[] = [];
  const push = (op: Extract<StudyRoundSyncOperation, { type: "answer" }>) => { ops.push(op); local = predict(local, op); };
  push({ ...answer(local, "know"), elapsedMs: 90 * 60_000 }); // 10:30
  push({ ...answer(local, "unknown", randomUUID()), elapsedMs: 5 * 60 * 60_000 }); // before the round: 10:00
  push({ ...answer(local, "know"), elapsedMs: 60 * 60_000 }); // word already has a 12:00 event: 12:00
  push(answer(local, "know")); // no age: now
  const result = await store.syncStudyRound(CLIENT, round.id, ops);
  assert.equal(result.kind, "updated");
  assert.equal(result.applied, 4);
  const dashboard = await store.getDashboard(CLIENT, book.id);
  assert(dashboard);
  const timeOf = (wordId: string, kind: string) => dashboard.recentActivity.find((event) => event.wordId === wordId && event.kind === kind)?.occurredAt;
  assert.equal(timeOf(round.queue[0]!.wordId, "new"), "2026-08-02T10:30:00.000Z");
  assert.equal(timeOf(round.queue[1]!.wordId, "new"), "2026-08-02T10:00:00.000Z");
  assert.equal(timeOf(thirdWordId, "new"), "2026-08-02T12:00:00.000Z");
  assert.equal(timeOf(round.queue[3]!.wordId, "new"), "2026-08-02T12:00:00.000Z");
  assert.equal((await store.getMyWordbook(CLIENT, book.id))?.updatedAt, "2026-08-02T12:00:00.000Z", "backdated answers never move the book back in time");
});

test("resumed rounds and conflicts carry every word of the round (review P1-6)", async () => {
  const store = new InMemoryStudyStore();
  const { book, round } = await startRound(store);
  // Miss the first word, then pass it on its retry: it is answered and out of the queue.
  let local: { queue: StudyRoundView["queue"]; revision: number } = { queue: round.queue, revision: round.revision };
  const ops: StudyRoundSyncOperation[] = [];
  const push = (op: Extract<StudyRoundSyncOperation, { type: "answer" }>) => { ops.push(op); local = predict(local, op); };
  const missedWordId = round.queue[0]!.wordId;
  push(answer(local, "unknown", randomUUID()));
  while (local.queue.some((task) => task.wordId === missedWordId)) push(answer(local, "know"));
  const synced = await store.syncStudyRound(CLIENT, round.id, ops);
  assert.equal(synced.kind, "updated");

  const resumed = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!;
  assert.equal(resumed.resumed, true);
  const wordIds = new Set(resumed.round.words?.map((word) => word.id));
  assert.ok(wordIds.has(missedWordId), "the answered (and missed) word is still described for the summary");
  assert.equal(wordIds.size, round.wordIds.length);
  assert.equal(Object.keys(resumed.round.previews ?? {}).length, round.wordIds.length);

  // Another device undoes twice; this device's next answer conflicts and gets the whole round back.
  for (let index = 0; index < 2; index += 1) {
    const current = (await store.getStudyRound(CLIENT, round.id))!;
    const undone = await store.syncStudyRound(CLIENT, round.id, [{ type: "undo", operationId: randomUUID(), revision: current.revision }]);
    assert.equal(undone.kind, "updated");
  }
  const conflict = await store.syncStudyRound(CLIENT, round.id, [answer(local, "know")]);
  assert.equal(conflict.kind, "conflict");
  assert(conflict.kind === "conflict");
  const conflictWords = new Set(conflict.round.words?.map((word) => word.id));
  for (const task of conflict.round.queue) assert.ok(conflictWords.has(task.wordId), `conflict view describes queued word ${task.wordId}`);
});

test("an answer age is capped at one round lifetime (review P2-1)", async () => {
  const { parseStudyRoundAnswer, MAX_ANSWER_AGE_MS } = await import("../src/study/validation.js");
  const base = { taskId: randomUUID(), operationId: randomUUID(), response: "know", revision: 0 };
  assert.equal(parseStudyRoundAnswer({ ...base, elapsedMs: 5 * 24 * 60 * 60 * 1000 })?.elapsedMs, MAX_ANSWER_AGE_MS);
  assert.equal(parseStudyRoundAnswer({ ...base, elapsedMs: 90_000 })?.elapsedMs, 90_000);
  assert.equal(parseStudyRoundAnswer({ ...base, elapsedMs: -5 })?.elapsedMs, undefined);
});
