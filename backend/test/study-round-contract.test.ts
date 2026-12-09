import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { InMemoryStudyStore } from "../src/study/store.js";
import type { StudyRoundSyncOperation, StudyRoundView, WordbookStudyPreferences } from "../src/study/types.js";

/**
 * The browser advances a study round locally (frontend/src/features/flashcards/roundEngine.ts) and
 * only syncs later. This contract test replays random sessions — answers, misses, 标熟 and undos,
 * flushed in random batches — through that engine and the real store, and requires identical rounds.
 */
type Progress = Pick<StudyRoundView, "queue" | "passedTaskKeys" | "completedWordIds" | "masteredWordIds" | "vagueWordIds" | "unknownWordIds" | "revision" | "completedAt">;
type Engine = {
  applyLocalAnswer(round: Progress & Pick<StudyRoundView, "exerciseTypes">, response: string, retryTaskId: string, nowIso: string): { next: Progress; recordsEvent: boolean } | null;
  progressOf(round: Progress): Progress;
};

const enginePath = new URL("../../frontend/src/features/flashcards/roundEngine.ts", import.meta.url).href;

const CLIENT = "round-contract-client-01";

function entry(word: string) {
  return { word, phonetic: "", source: "user" as const, meanings: [{ pos: "noun", definition: `${word} meaning` }], zhMeaning: `${word} 释义`, zhMeaningSource: "user" as const };
}

function preferences(exerciseTypes: Array<"self-rating" | "meaning-choice">): WordbookStudyPreferences {
  const mode = { meaningPreference: "zh" as const, showExamples: true, showPhonetic: true, autoPlayAudio: false, exerciseTypes };
  return {
    plan: { newWords: 12, dictation: 0, backlogReviews: 0 },
    modes: {
      new: mode,
      review: mode,
      dictation: { meaningPreference: "zh", showExamples: true, showPhonetic: false, autoPlayAudio: false, underlineMistakes: true, showMeaning: true, showCharacterMask: false },
    },
  };
}

/** Deterministic PRNG so a failing seed can be replayed. */
function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function comparable(round: Progress) {
  return {
    queue: round.queue.map((task) => `${task.id}|${task.wordId}|${task.exercise}`),
    passedTaskKeys: [...round.passedTaskKeys].sort(),
    completedWordIds: round.completedWordIds,
    masteredWordIds: round.masteredWordIds,
    vagueWordIds: round.vagueWordIds,
    unknownWordIds: round.unknownWordIds,
    revision: round.revision,
    completed: Boolean(round.completedAt),
  };
}

for (const exerciseTypes of [["self-rating"], ["self-rating", "meaning-choice"]] as const) {
  test(`frontend round engine matches the server for random sessions (${exerciseTypes.join(" + ")})`, async () => {
    const engine = await import(enginePath) as Engine;
    const totals = { steps: 0, undos: 0, sentUndos: 0, misses: 0, reviewRounds: 0 };
    for (let seed = 1; seed <= 25; seed += 1) {
      const random = rng(seed * 7919 + exerciseTypes.length);
      let clock = Date.parse("2026-08-02T02:00:00.000Z");
      const store = new InMemoryStudyStore({ now: () => new Date(clock) });
      const words = Array.from({ length: 6 + Math.floor(random() * 6) }, (_, index) => entry(`contract${String.fromCharCode(97 + index)}${seed}`.replace(/\d/g, (digit) => String.fromCharCode(97 + Number(digit)))));
      const book = await store.createMyWordbook(CLIENT, { title: `Contract ${seed}`, words });
      await store.updateMyWordbook(CLIENT, book.id, { studyPreferences: preferences([...exerciseTypes]) });
      const mode = seed % 2 ? "review" : "new";
      if (mode === "review") {
        // Learn every word once, then come back when all of them are due.
        let learning = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode: "new" }))!.round;
        while (learning.queue.length) {
          const task = learning.queue[0]!;
          const result = await store.syncStudyRound(CLIENT, learning.id, [{
            type: "answer", taskId: task.id, operationId: randomUUID(), revision: learning.revision,
            response: task.exercise === "meaning-choice" ? "correct" : "know",
          }]);
          assert(result.kind === "updated");
          learning = result.round;
        }
        // Just past the latest due time: every word is in the regular (not backlog) review lane.
        const dues = (await store.listWords(CLIENT, book.id))!.map((word) => Date.parse(word.nextReviewAt ?? ""));
        clock = Math.max(...dues.filter(Number.isFinite)) + 60 * 60 * 1000;
      }
      const started = (await store.startStudyRound(CLIENT, { wordbookId: book.id, mode }))!.round;
      if (mode === "review") {
        assert.ok(started.queue.length > 0, `seed ${seed}: review round is empty`);
        totals.reviewRounds += 1;
      }

      let local: Progress = engine.progressOf(started);
      const undoStack: Array<{ before: Progress; operationId: string }> = [];
      let unsent: StudyRoundSyncOperation[] = [];
      let steps = 0;
      const flush = async () => {
        if (!unsent.length) return;
        const result = await store.syncStudyRound(CLIENT, started.id, unsent);
        assert.equal(result.kind, "updated", `seed ${seed}: sync refused at step ${steps}`);
        assert(result.kind === "updated");
        assert.equal(result.applied, unsent.length);
        unsent = [];
        assert.deepEqual(comparable(result.round), comparable(local), `seed ${seed}: server and local diverged at step ${steps}`);
      };

      while (local.queue.length && steps < 200) {
        steps += 1;
        const roll = random();
        const top = undoStack.at(-1);
        if (top && roll < 0.15) {
          // Undo: retract an unsent last answer locally, otherwise queue an undo operation.
          const last = unsent.at(-1);
          totals.undos += 1;
          if (last && last.operationId === top.operationId) {
            unsent.pop();
            local = top.before;
          } else {
            totals.sentUndos += 1;
            unsent.push({ type: "undo", operationId: randomUUID(), revision: local.revision });
            local = { ...top.before, revision: local.revision + 1 };
          }
          undoStack.pop();
        } else {
          const task = local.queue[0]!;
          const choices = task.exercise === "self-rating" ? ["know", "know", "vague", "unknown", "mastered"] : ["correct", "correct", "incorrect", "mastered"];
          const response = choices[Math.floor(random() * choices.length)]!;
          const retryTaskId = randomUUID();
          const applied = engine.applyLocalAnswer({ ...local, exerciseTypes: started.exerciseTypes }, response, retryTaskId, new Date().toISOString());
          assert(applied, `seed ${seed}: engine refused ${response}`);
          const operationId = randomUUID();
          const missed = response === "vague" || response === "unknown" || response === "incorrect";
          if (missed) totals.misses += 1;
          unsent.push({
            type: "answer",
            taskId: task.id,
            response: response as "know",
            operationId,
            revision: local.revision,
            ...(missed ? { retryTaskId } : {}),
          });
          undoStack.push({ before: local, operationId });
          if (undoStack.length > 20) undoStack.shift();
          local = applied.next;
        }
        if (random() < 0.3 || !local.queue.length) await flush();
      }
      await flush();
      totals.steps += steps;
      const final = await store.getStudyRound(CLIENT, started.id);
      assert(final);
      assert.deepEqual(comparable(final), comparable(local), `seed ${seed}: final state differs`);
    }
    // Guard against a vacuous run: the sessions must exercise misses and both undo paths.
    assert.ok(totals.steps > 200 && totals.misses > 20 && totals.undos > 20 && totals.sentUndos > 5 && totals.reviewRounds >= 12, JSON.stringify(totals));
  });
}
