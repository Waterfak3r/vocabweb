import type { StudyRoundTask, StudyRoundView } from '../../data/workspaceApi'

/**
 * Local replica of the server's study-round transition (backend `applyRoundAnswer`), so a rating
 * advances the card immediately and the network only confirms it later. Keep in sync with
 * `backend/src/study/store.ts` (retryOffset, roundTaskKey, answer bookkeeping).
 */
export type RoundResponse = 'know' | 'vague' | 'unknown' | 'correct' | 'incorrect' | 'mastered'

/** The round fields an answer changes; everything else in the view is static for the round. */
export type RoundProgress = Pick<
  StudyRoundView,
  'queue' | 'passedTaskKeys' | 'completedWordIds' | 'masteredWordIds' | 'vagueWordIds' | 'unknownWordIds' | 'revision' | 'completedAt'
>

export function stableHash(value: string): number {
  let result = 2_166_136_261
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index)
    result = Math.imul(result, 16_777_619)
  }
  return result >>> 0
}

/** Missed words return after 3-5 other cards, deterministic per retry task id. */
export function retryOffset(taskId: string): number {
  return 3 + (stableHash(taskId) % 3)
}

export function roundTaskKey(task: Pick<StudyRoundTask, 'wordId' | 'exercise'>): string {
  return `${task.wordId}:${task.exercise}`
}

export function progressOf(round: RoundProgress): RoundProgress {
  return {
    queue: round.queue.map((task) => ({ ...task })),
    passedTaskKeys: [...round.passedTaskKeys],
    completedWordIds: [...round.completedWordIds],
    masteredWordIds: [...round.masteredWordIds],
    vagueWordIds: [...round.vagueWordIds],
    unknownWordIds: [...round.unknownWordIds],
    revision: round.revision,
    ...(round.completedAt ? { completedAt: round.completedAt } : {}),
  }
}

export function responseFits(task: StudyRoundTask, response: RoundResponse): boolean {
  if (response === 'mastered') return true
  return task.exercise === 'self-rating'
    ? response === 'know' || response === 'vague' || response === 'unknown'
    : response === 'correct' || response === 'incorrect'
}

export type LocalAnswer = {
  next: RoundProgress
  /** True when the server records a learning event for this word (its schedule may change today). */
  recordsEvent: boolean
}

/**
 * Apply one answer to the front card. `retryTaskId` must be sent to the server with the answer so
 * both sides insert the same re-test card. Returns null when the answer does not fit the front card.
 */
export function applyLocalAnswer(
  round: RoundProgress & Pick<StudyRoundView, 'exerciseTypes'>,
  response: RoundResponse,
  retryTaskId: string,
  nowIso: string,
): LocalAnswer | null {
  const task = round.queue[0]
  if (!task || round.completedAt || !responseFits(task, response)) return null
  const next = progressOf(round)
  let recordsEvent = false
  const passed = response === 'know' || response === 'correct'
  if (response === 'mastered') {
    recordsEvent = true
    next.queue = next.queue.filter((queued) => queued.wordId !== task.wordId)
    for (const exercise of round.exerciseTypes) {
      const key = roundTaskKey({ wordId: task.wordId, exercise })
      if (!next.passedTaskKeys.includes(key)) next.passedTaskKeys.push(key)
    }
    if (!next.completedWordIds.includes(task.wordId)) next.completedWordIds.push(task.wordId)
    if (!next.masteredWordIds.includes(task.wordId)) next.masteredWordIds.push(task.wordId)
  } else {
    next.queue.shift()
    if (passed) {
      const key = roundTaskKey(task)
      if (!next.passedTaskKeys.includes(key)) next.passedTaskKeys.push(key)
    } else {
      recordsEvent = true
      const collection = response === 'vague' ? next.vagueWordIds : next.unknownWordIds
      if (!collection.includes(task.wordId)) collection.push(task.wordId)
      const retry = { ...task, id: retryTaskId }
      next.queue.splice(Math.min(next.queue.length, retryOffset(retry.id)), 0, retry)
    }
    const completed = round.exerciseTypes.every((exercise) =>
      next.passedTaskKeys.includes(roundTaskKey({ wordId: task.wordId, exercise })))
    if (completed && !next.completedWordIds.includes(task.wordId)) {
      recordsEvent = true
      next.completedWordIds.push(task.wordId)
    }
  }
  next.revision = round.revision + 1
  if (next.queue.length === 0) next.completedAt = nowIso
  return { next, recordsEvent }
}

/** RFC 4122 v4 id (the server only accepts UUID-shaped operation and task ids). */
export function newUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
  else for (let index = 0; index < 16; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
