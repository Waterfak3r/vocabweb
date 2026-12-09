import { safeLocalStorage, storageKey, type StorageLike } from '../lib/storage'
import { getStudyClientId } from './studyApi'
import {
  WorkspaceApiError,
  parseStudyRound,
  type StudyRoundSyncOperation,
  type StudyRoundSyncResult,
  type StudyRoundView,
} from './workspaceApi'

/**
 * Background sync for study-round answers.
 *
 * Answers are applied locally first and queued here; the queue is written to localStorage (or kept
 * in memory when storage is blocked) before any request, then sent in batches. Every operation has
 * a client-generated id the server applies at most once, so resending after a lost response, a
 * keepalive flush racing a normal flush, or a reload can never double count.
 */
export const STUDY_OUTBOX_KEY = storageKey('study-outbox', 1)
/** Send right away once this many answers are waiting. */
export const SYNC_BATCH_THRESHOLD = 10
/** Otherwise send this long after the latest answer… */
export const SYNC_IDLE_MS = 2_500
/** …but never hold an answer longer than this. */
export const SYNC_MAX_DELAY_MS = 8_000
const MAX_OPERATIONS_PER_REQUEST = 100
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000]
/** Rounds expire a day after their last change; a queue this old can never be applied. */
const STALE_ENTRY_MS = 7 * 24 * 60 * 60 * 1000

/**
 * `owner` is the data client id the ops were queued under. A queue is only ever sent as that
 * identity: after a logout (or another account signing in on this browser) it waits until its
 * owner is back instead of being refused under the wrong identity and dropped.
 */
type StoredEntry = { ops: StudyRoundSyncOperation[]; updatedAt: number; owner?: string }
type StoredOutbox = Record<string, StoredEntry>

let memoryOutbox: StoredOutbox = {}
let ownerOf: () => string = () => getStudyClientId()

/** Test hook: who the current data identity is. */
export function setStudyOutboxOwner(provider: () => string) {
  ownerOf = provider
}

function ownedByCurrent(entry: StoredEntry | undefined, owner = ownerOf()) {
  return Boolean(entry) && (entry!.owner === undefined || entry!.owner === owner)
}

function storageOf(storage?: StorageLike) {
  return storage ?? safeLocalStorage()
}

export function readOutbox(storage?: StorageLike): StoredOutbox {
  const target = storageOf(storage)
  if (!target) return { ...memoryOutbox }
  try {
    const raw = target.getItem(STUDY_OUTBOX_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ...memoryOutbox }
    const result: StoredOutbox = {}
    for (const [roundId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null || !Array.isArray((entry as StoredEntry).ops)) continue
      const ops = (entry as StoredEntry).ops.filter(isOperation)
      const owner = (entry as StoredEntry).owner
      if (ops.length) result[roundId] = { ops, updatedAt: Number((entry as StoredEntry).updatedAt) || Date.now(), ...(typeof owner === 'string' ? { owner } : {}) }
    }
    // This tab's own queue is authoritative when a storage write failed after an earlier success.
    return { ...result, ...memoryOutbox }
  } catch {
    return { ...memoryOutbox }
  }
}

function isOperation(value: unknown): value is StudyRoundSyncOperation {
  if (typeof value !== 'object' || value === null) return false
  const op = value as Record<string, unknown>
  if (typeof op.operationId !== 'string' || typeof op.revision !== 'number') return false
  return op.type === 'undo' || (op.type === 'answer' && typeof op.taskId === 'string' && typeof op.response === 'string')
}

function writeRound(roundId: string, ops: StudyRoundSyncOperation[], storage: StorageLike | undefined, owner: string) {
  // Memory always mirrors the queue, so a storage failure mid-session cannot lose answers.
  if (ops.length) memoryOutbox[roundId] = { ops: [...ops], updatedAt: Date.now(), owner }
  else delete memoryOutbox[roundId]
  const target = storageOf(storage)
  if (!target) return
  try {
    const raw = target.getItem(STUDY_OUTBOX_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    const all = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as StoredOutbox : {}
    if (ops.length) all[roundId] = { ops, updatedAt: Date.now(), owner }
    else delete all[roundId]
    if (Object.keys(all).length) target.setItem(STUDY_OUTBOX_KEY, JSON.stringify(all))
    else target.removeItem(STUDY_OUTBOX_KEY)
  } catch {
    // Quota or privacy mode: the in-memory copy above still drives this session.
  }
}

export type SyncApi = {
  syncStudyRound(id: string, operations: StudyRoundSyncOperation[], options?: { keepalive?: boolean }): Promise<StudyRoundSyncResult>
}

export type SyncRejection = {
  kind: 'conflict' | 'gone'
  /** Latest server round (conflict only). */
  round?: StudyRoundView
  /** Local operations the server refused; the caller must roll its optimistic state back. */
  dropped: number
}

export type SyncerHandlers = {
  onSynced?: (result: StudyRoundSyncResult, pending: number) => void
  onRejected?: (rejection: SyncRejection) => void
  /** `offline` after a failed attempt, `idle` once everything is confirmed. */
  onStatus?: (status: 'idle' | 'pending' | 'offline', pending: number) => void
}

/** Classify a failed sync: retry (network/5xx/timeout) or give up and roll back (4xx). */
function rejectionOf(error: unknown): { retry: true } | { retry: false; kind: 'conflict' | 'gone'; applied: number; round?: StudyRoundView } {
  if (!(error instanceof WorkspaceApiError)) return { retry: true }
  if (error.status === 409) {
    const applied = Number(error.details?.applied) || 0
    const round = parseStudyRound(error.details?.round) ?? undefined
    return { retry: false, kind: 'conflict', applied, ...(round ? { round } : {}) }
  }
  // 401 (session ended elsewhere) stays queued: it is resent once this identity signs in again.
  if (error.status === 404 || error.status === 400 || error.status === 403) {
    return { retry: false, kind: 'gone', applied: Number(error.details?.applied) || 0 }
  }
  return { retry: true }
}

/** One round's queue. Ops are always sent oldest first, so the in-flight set is a prefix. */
export class StudyRoundSyncer {
  private ops: StudyRoundSyncOperation[]
  private readonly inFlight = new Set<string>()
  /** Handed to a keepalive request: the server may already have applied them, so never retract. */
  private readonly maybeApplied = new Set<string>()
  private readonly owner = ownerOf()
  private rejections = 0
  private timerDueAt = 0
  private sending: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private firstQueuedAt: number | null = null
  private failures = 0
  private disposed = false
  private readonly onOnline = () => { this.failures = 0; void this.flush() }
  private readonly onHide = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') this.flushOnExit()
  }
  private readonly onPageHide = () => this.flushOnExit()

  constructor(
    private readonly api: SyncApi,
    readonly roundId: string,
    private readonly handlers: SyncerHandlers = {},
    private readonly storage?: StorageLike,
  ) {
    const stored = readOutbox(storage)[roundId]
    this.ops = ownedByCurrent(stored, this.owner) ? stored!.ops : []
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onOnline)
      window.addEventListener('pagehide', this.onPageHide)
      document.addEventListener('visibilitychange', this.onHide)
    }
    if (this.ops.length) this.schedule()
  }

  get pending() { return this.ops.length }

  has(operationId: string) { return this.ops.some((op) => op.operationId === operationId) }

  enqueue(op: StudyRoundSyncOperation) {
    this.ops.push(op)
    this.persist()
    this.handlers.onStatus?.(this.failures ? 'offline' : 'pending', this.ops.length)
    this.schedule()
  }

  /** Take back an answer that has not left the browser yet. False when it is (or may be) sent. */
  retract(operationId: string): boolean {
    const index = this.ops.findIndex((op) => op.operationId === operationId)
    if (index < 0 || this.inFlight.has(operationId) || this.maybeApplied.has(operationId) || index !== this.ops.length - 1) return false
    this.ops.splice(index, 1)
    this.persist()
    if (!this.ops.length) {
      this.clearTimer()
      this.firstQueuedAt = null
      this.handlers.onStatus?.('idle', 0)
    }
    return true
  }

  /**
   * Send now and resolve true once everything queued so far is confirmed. False when it could not
   * be sent, or when the server refused part of it (a conflict replaced this round's progress).
   */
  async flushAll(): Promise<boolean> {
    const rejectionsBefore = this.rejections
    // Keep going while each request makes progress; a long offline backlog spans many batches.
    for (let stalled = 0; stalled < 2 && this.ops.length && !this.disposed;) {
      const before = this.ops.length
      this.clearTimer()
      await this.flush()
      if (this.sending) await this.sending
      stalled = this.ops.length < before ? 0 : stalled + 1
    }
    return this.ops.length === 0 && this.rejections === rejectionsBefore
  }

  /** Page is going away: send every unconfirmed op with keepalive (idempotent with any in-flight request). */
  flushOnExit() {
    if (!this.ops.length) return
    const batch = this.ops.slice(0, MAX_OPERATIONS_PER_REQUEST)
    for (const op of batch) this.maybeApplied.add(op.operationId)
    void this.api.syncStudyRound(this.roundId, batch, { keepalive: true })
      .then((result) => this.accept(batch, result))
      .catch(() => { /* still in storage; the next visit resends it */ })
  }

  dispose() {
    this.disposed = true
    this.clearTimer()
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline)
      window.removeEventListener('pagehide', this.onPageHide)
      document.removeEventListener('visibilitychange', this.onHide)
    }
  }

  private persist(confirmed?: ReadonlySet<string>) {
    // After dispose a newer session may own this round's queue: only remove what was confirmed.
    if (this.disposed && confirmed) {
      const entry = readOutbox(this.storage)[this.roundId]
      if (!ownedByCurrent(entry, this.owner)) return
      writeRound(this.roundId, entry!.ops.filter((op) => !confirmed.has(op.operationId)), this.storage, this.owner)
      return
    }
    if (this.disposed) return
    writeRound(this.roundId, this.ops, this.storage, this.owner)
  }

  private clearTimer() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.timerDueAt = 0
  }

  private schedule(delayOverride?: number) {
    if (this.disposed || !this.ops.length) return
    const now = Date.now()
    if (this.firstQueuedAt === null) this.firstQueuedAt = now
    const unsent = this.ops.length - this.inFlight.size
    let delay = delayOverride ?? (unsent >= SYNC_BATCH_THRESHOLD ? 0 : Math.min(SYNC_IDLE_MS, Math.max(0, this.firstQueuedAt + SYNC_MAX_DELAY_MS - now)))
    if (this.failures && delayOverride === undefined) {
      delay = Math.max(delay, RETRY_DELAYS_MS[Math.min(this.failures, RETRY_DELAYS_MS.length) - 1]!)
      // While backing off, new answers must not keep pushing the retry further out.
      if (this.timer !== null && this.timerDueAt <= now + delay) return
    }
    this.clearTimer()
    this.timerDueAt = now + delay
    this.timer = setTimeout(() => { this.timer = null; this.timerDueAt = 0; void this.flush() }, delay)
  }

  async flush(): Promise<void> {
    if (this.disposed && !this.ops.length) return
    if (this.sending) return await this.sending
    const batch = this.ops.slice(0, MAX_OPERATIONS_PER_REQUEST)
    if (!batch.length) return
    for (const op of batch) this.inFlight.add(op.operationId)
    this.sending = (async () => {
      try {
        const result = await this.api.syncStudyRound(this.roundId, batch)
        this.failures = 0
        this.accept(batch, result)
      } catch (error) {
        const verdict = rejectionOf(error)
        if (verdict.retry) {
          this.failures += 1
          this.handlers.onStatus?.('offline', this.ops.length)
        } else {
          this.reject(batch, verdict)
        }
      } finally {
        for (const op of batch) this.inFlight.delete(op.operationId)
        this.sending = null
        if (this.ops.length) {
          this.firstQueuedAt = this.failures ? this.firstQueuedAt : Date.now()
          this.schedule()
        } else {
          this.firstQueuedAt = null
        }
      }
    })()
    return await this.sending
  }

  /** Drop the confirmed ops by id; a keepalive and a normal request may confirm the same ones. */
  private accept(batch: StudyRoundSyncOperation[], result: StudyRoundSyncResult) {
    const confirmed = new Set(batch.slice(0, result.applied).map((op) => op.operationId))
    const before = this.ops.length
    this.ops = this.ops.filter((op) => !confirmed.has(op.operationId))
    if (this.ops.length !== before) this.persist(confirmed)
    this.handlers.onSynced?.(result, this.ops.length)
    if (!this.ops.length) this.handlers.onStatus?.('idle', 0)
  }

  /** The server refused part of the queue: everything after the applied prefix is void. */
  private reject(batch: StudyRoundSyncOperation[], verdict: { kind: 'conflict' | 'gone'; applied: number; round?: StudyRoundView }) {
    const confirmed = new Set(batch.slice(0, verdict.applied).map((op) => op.operationId))
    const dropped = this.ops.filter((op) => !confirmed.has(op.operationId)).length
    const refused = new Set(this.ops.map((op) => op.operationId))
    this.rejections += 1
    this.ops = []
    this.persist(refused)
    this.clearTimer()
    this.handlers.onRejected?.({ kind: verdict.kind, ...(verdict.round ? { round: verdict.round } : {}), dropped })
    this.handlers.onStatus?.('idle', 0)
  }
}

/**
 * Send answers left over from an earlier page (closed tab, crash, offline). Rounds the server
 * refuses are dropped: they were finished or changed elsewhere. Returns false if any stayed queued.
 */
export async function flushStoredStudyOutbox(api: SyncApi, storage?: StorageLike): Promise<boolean> {
  const outbox = readOutbox(storage)
  const owner = ownerOf()
  let clean = true
  for (const [roundId, entry] of Object.entries(outbox)) {
    if (!ownedByCurrent(entry, owner)) {
      // Another identity's queue: keep it for when that identity is back, unless it can no longer apply.
      if (Date.now() - entry.updatedAt > STALE_ENTRY_MS) writeRound(roundId, [], storage, entry.owner ?? owner)
      continue
    }
    let ops = entry.ops
    while (ops.length) {
      const batch = ops.slice(0, MAX_OPERATIONS_PER_REQUEST)
      try {
        const result = await api.syncStudyRound(roundId, batch)
        const confirmed = new Set(batch.slice(0, result.applied).map((op) => op.operationId))
        ops = ops.filter((op) => !confirmed.has(op.operationId))
        if (!confirmed.size) break
      } catch (error) {
        const verdict = rejectionOf(error)
        if (verdict.retry) { clean = false; break }
        ops = []
      }
    }
    // Merge with anything this tab queued meanwhile for the same round.
    const latest = readOutbox(storage)[roundId]?.ops ?? []
    const sentIds = new Set(entry.ops.map((op) => op.operationId))
    const remaining = [...ops, ...latest.filter((op) => !sentIds.has(op.operationId))]
    writeRound(roundId, remaining, storage, owner)
  }
  return clean
}

/** Whether this identity has answers waiting (another account's queue does not count). */
export function hasPendingStudyOutbox(storage?: StorageLike): boolean {
  const owner = ownerOf()
  return Object.values(readOutbox(storage)).some((entry) => ownedByCurrent(entry, owner))
}

/**
 * Before the data identity changes (log in, register, log out): try to deliver this identity's
 * queue while it can still be sent as itself. Gives up after `timeoutMs`; whatever is left stays
 * stored under its owner and is resent when that identity returns.
 */
export async function flushStudyOutboxBeforeIdentityChange(api: SyncApi, timeoutMs = 4_000, storage?: StorageLike): Promise<void> {
  if (!hasPendingStudyOutbox(storage)) return
  await Promise.race([
    flushStoredStudyOutbox(api, storage).catch(() => false),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ])
}

/** Test hook: forget the in-memory mirror. */
export function resetStudyOutboxMemory() {
  memoryOutbox = {}
}
