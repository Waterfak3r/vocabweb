import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  STUDY_OUTBOX_KEY,
  SYNC_BATCH_THRESHOLD,
  SYNC_IDLE_MS,
  SYNC_MAX_DELAY_MS,
  StudyRoundSyncer,
  flushStoredStudyOutbox,
  readOutbox,
  resetStudyOutboxMemory,
  type SyncApi,
} from './studyRoundOutbox'
import { WorkspaceApiError, type StudyRoundSyncOperation, type StudyRoundView } from './workspaceApi'

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
}

function brokenStorage() {
  return {
    getItem: () => { throw new Error('SecurityError') },
    setItem: () => { throw new Error('QuotaExceededError') },
    removeItem: () => { throw new Error('SecurityError') },
  }
}

let counter = 0
function answer(revision: number): StudyRoundSyncOperation {
  counter += 1
  return { type: 'answer', taskId: `task-${counter}`, response: 'know', operationId: `op-${counter}`, revision }
}

const roundView = { id: 'round-1', revision: 0 } as unknown as StudyRoundView

/** Fake server: applies operations once by id, like the real endpoint. */
function fakeApi() {
  const applied = new Set<string>()
  const calls: Array<{ ops: StudyRoundSyncOperation[]; keepalive: boolean }> = []
  let mode: 'ok' | 'offline' | 'conflict' | 'gone' = 'ok'
  const api: SyncApi & { calls: typeof calls; applied: Set<string>; setMode(next: typeof mode): void } = {
    calls,
    applied,
    setMode(next) { mode = next },
    async syncStudyRound(_id, operations, options) {
      calls.push({ ops: operations, keepalive: Boolean(options?.keepalive) })
      if (mode === 'offline') throw new TypeError('Failed to fetch')
      if (mode === 'conflict') throw new WorkspaceApiError(409, 'STUDY_ROUND_CONFLICT', 'conflict', { applied: 1, round: null })
      if (mode === 'gone') throw new WorkspaceApiError(404, 'STUDY_ROUND_NOT_FOUND', 'gone', { applied: 0 })
      for (const op of operations) applied.add(op.operationId)
      return { applied: operations.length, round: roundView }
    },
  }
  return api
}

beforeEach(() => {
  vi.useFakeTimers()
  resetStudyOutboxMemory()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('study round outbox', () => {
  it('persists before sending and batches a burst of answers into one request', async () => {
    const storage = memoryStorage()
    const api = fakeApi()
    const syncer = new StudyRoundSyncer(api, 'round-1', {}, storage)
    for (let index = 0; index < 5; index += 1) syncer.enqueue(answer(index))
    expect(readOutbox(storage)['round-1']?.ops).toHaveLength(5)
    expect(api.calls).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(SYNC_IDLE_MS)
    expect(api.calls).toHaveLength(1)
    expect(api.calls[0]!.ops).toHaveLength(5)
    expect(syncer.pending).toBe(0)
    expect(storage.values.has(STUDY_OUTBOX_KEY)).toBe(false)
    syncer.dispose()
  })

  it('sends at once when the batch threshold is reached and never holds answers past the max delay', async () => {
    const api = fakeApi()
    const syncer = new StudyRoundSyncer(api, 'round-1', {}, memoryStorage())
    for (let index = 0; index < SYNC_BATCH_THRESHOLD; index += 1) syncer.enqueue(answer(index))
    await vi.advanceTimersByTimeAsync(0)
    expect(api.calls).toHaveLength(1)
    // A steady trickle (one answer per second) still flushes within the max delay.
    for (let second = 0; second < SYNC_MAX_DELAY_MS / 1000; second += 1) {
      syncer.enqueue(answer(100 + second))
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(api.calls.length).toBeGreaterThanOrEqual(2)
    syncer.dispose()
  })

  it('keeps answers through network failures and delivers each exactly once after reconnecting', async () => {
    const storage = memoryStorage()
    const api = fakeApi()
    const statuses: string[] = []
    const syncer = new StudyRoundSyncer(api, 'round-1', { onStatus: (status) => statuses.push(status) }, storage)
    api.setMode('offline')
    const ops = [answer(0), answer(1), answer(2)]
    for (const op of ops) syncer.enqueue(op)
    await vi.advanceTimersByTimeAsync(SYNC_IDLE_MS)
    expect(statuses).toContain('offline')
    expect(syncer.pending).toBe(3)
    expect(readOutbox(storage)['round-1']?.ops).toHaveLength(3)
    api.setMode('ok')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(syncer.pending).toBe(0)
    expect([...api.applied]).toEqual(ops.map((op) => op.operationId))
    expect(statuses.at(-1)).toBe('idle')
    syncer.dispose()
  })

  it('lets a keepalive exit flush and a normal flush race without losing or duplicating ops', async () => {
    const api = fakeApi()
    const syncer = new StudyRoundSyncer(api, 'round-1', {}, memoryStorage())
    const ops = [answer(0), answer(1)]
    for (const op of ops) syncer.enqueue(op)
    const normal = syncer.flush()
    syncer.flushOnExit()
    await normal
    await vi.advanceTimersByTimeAsync(0)
    expect(api.calls.map((call) => call.keepalive)).toEqual([false, true])
    expect(syncer.pending).toBe(0)
    expect(api.applied.size).toBe(2)
    syncer.dispose()
  })

  it('retracts only an answer that has not been sent', async () => {
    const api = fakeApi()
    const syncer = new StudyRoundSyncer(api, 'round-1', {}, memoryStorage())
    const first = answer(0)
    syncer.enqueue(first)
    expect(syncer.retract(first.operationId)).toBe(true)
    expect(syncer.pending).toBe(0)
    const second = answer(0)
    syncer.enqueue(second)
    const sending = syncer.flush()
    expect(syncer.retract(second.operationId)).toBe(false)
    await sending
    expect(api.applied.has(second.operationId)).toBe(true)
    syncer.dispose()
  })

  it('drops refused operations and reports how many were lost', async () => {
    const api = fakeApi()
    const rejections: Array<{ kind: string; dropped: number }> = []
    const syncer = new StudyRoundSyncer(api, 'round-1', { onRejected: (rejection) => rejections.push(rejection) }, memoryStorage())
    api.setMode('conflict')
    for (let index = 0; index < 3; index += 1) syncer.enqueue(answer(index))
    await syncer.flush()
    expect(rejections).toEqual([{ kind: 'conflict', dropped: 2 }])
    expect(syncer.pending).toBe(0)
    api.setMode('gone')
    syncer.enqueue(answer(5))
    await syncer.flush()
    expect(rejections.at(-1)).toEqual({ kind: 'gone', dropped: 1 })
    syncer.dispose()
  })

  it('keeps working in memory when storage is blocked', async () => {
    const api = fakeApi()
    const syncer = new StudyRoundSyncer(api, 'round-1', {}, brokenStorage())
    syncer.enqueue(answer(0))
    expect(syncer.pending).toBe(1)
    expect(await syncer.flushAll()).toBe(true)
    expect(api.applied.size).toBe(1)
    syncer.dispose()
  })

  it('resends answers left by a closed page on the next visit, idempotently', async () => {
    const storage = memoryStorage()
    const api = fakeApi()
    api.setMode('offline')
    const syncer = new StudyRoundSyncer(api, 'round-old', {}, storage)
    const ops = [answer(0), answer(1)]
    for (const op of ops) syncer.enqueue(op)
    syncer.flushOnExit()
    await vi.advanceTimersByTimeAsync(0)
    syncer.dispose()
    resetStudyOutboxMemory()

    api.setMode('ok')
    expect(await flushStoredStudyOutbox(api, storage)).toBe(true)
    expect(storage.values.has(STUDY_OUTBOX_KEY)).toBe(false)
    expect(api.applied.size).toBe(2)
    // A second pass has nothing left to send.
    const callsBefore = api.calls.length
    expect(await flushStoredStudyOutbox(api, storage)).toBe(true)
    expect(api.calls.length).toBe(callsBefore)
  })
})
