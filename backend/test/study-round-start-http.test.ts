import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { StudyRoundView } from "../src/study/types.js";

const CLIENT = "round-start-client-0001";
const WORDS = ["anchor", "beacon", "candid", "dwell", "eager", "fathom", "gleam", "hollow"];

test("POST /api/study/rounds accepts learning new words ahead, and still rejects a new-word backlog", async () => {
  const store = new InMemoryStudyStore();
  const http: Server = createApp({ studyStore: store }).listen(0);
  await new Promise<void>((resolve) => http.once("listening", resolve));
  const baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  try {
    const book = await store.createMyWordbook(CLIENT, {
      title: "Ahead",
      words: WORDS.map((word) => ({ word, phonetic: "", source: "user" as const, meanings: [{ pos: "verb", definition: `${word} definition` }] })),
    });
    const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes: ["self-rating" as const] };
    await store.updateMyWordbook(CLIENT, book.id, {
      studyPreferences: {
        plan: { newWords: 2, dictation: 0, backlogReviews: 0, groupSize: 2 },
        modes: { new: mode, review: mode, dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false } },
      },
    });
    const headers = { "content-type": "application/json", "x-vocab-client-id": CLIENT };
    const start = async (body: unknown) => await fetch(`${baseUrl}/api/study/rounds`, { method: "POST", headers, body: JSON.stringify(body) });

    // Finish today's plan of two new words.
    const standard = await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" });
    assert(standard);
    let round = standard.round;
    for (const task of [...round.queue]) {
      const answered = await store.answerStudyRound(CLIENT, round.id, { taskId: task.id, response: "know", operationId: `op-${task.id}`, revision: round.revision });
      assert(answered && "round" in answered);
      round = answered.round as typeof round;
    }

    const ahead = await start({ wordbookId: book.id, mode: "new", scope: "ahead" });
    assert.equal(ahead.status, 201, await ahead.clone().text());
    const body = await ahead.json() as { round: StudyRoundView };
    assert.equal(body.round.scope, "ahead");
    assert.equal(body.round.wordIds.length, 2);
    assert.ok(body.round.wordIds.every((id) => !standard.round.wordIds.includes(id)));

    assert.equal((await start({ wordbookId: book.id, mode: "new", scope: "backlog" })).status, 400);
  } finally {
    await new Promise<void>((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
  }
});
