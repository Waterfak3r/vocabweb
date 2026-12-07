import type { WordbookItem } from '../domain/types'
import type { MyWordbook } from './workspaceApi'
import { storageKey } from '../lib/storage'

export type StudySummary = {
  date: string
  /** Total saved words. Local: local items. Remote: sum of every wordbook's wordCount. */
  wordbookTotal: number
  /** New words added today (local mode only; remote leaves 0). */
  addedToday: number
  /** Review-eligible words. Local: all items. Remote: recent book's learning + review. */
  reviewDue: number
  /** Dictation-eligible words. Local: all items. Remote: recent book's studied words. */
  dictationDue: number
  /** Remote mode: number of personal wordbooks. Local mode: 0. */
  wordbookCount: number
  /** Remote mode: the most-recently-updated wordbook, else null. Local mode: null. */
  recent: {
    title: string
    /** learning + review, the review-eligible words of this book. */
    reviewDue: number
    mastered: number
    unstudied: number
  } | null
  updatedAt: string
}

const CLIENT_ID_KEY = storageKey('client-id', 1)
let memoryClientId = ''
let storageUnavailable = false

function newClientId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

/** A stable anonymous identifier lets the backend keep a learner's daily record. */
export function getStudyClientId() {
  let candidate = ''
  try {
    const storage = typeof window === 'undefined' ? undefined : window.localStorage
    if (!storage) {
      storageUnavailable = true
      if (!memoryClientId) memoryClientId = newClientId()
      return memoryClientId
    }
    const existing = storage.getItem(CLIENT_ID_KEY)?.trim()
    if (existing) {
      storageUnavailable = false
      memoryClientId = existing
      return existing
    }

    candidate = storageUnavailable && memoryClientId ? memoryClientId : newClientId()
    storage.setItem(CLIENT_ID_KEY, candidate)
    storageUnavailable = false
    memoryClientId = candidate
    return candidate
  } catch {
    // Privacy-mode storage can fail; retaining an in-memory ID still keeps the request valid.
    storageUnavailable = true
    if (!memoryClientId) memoryClientId = candidate || newClientId()
    return memoryClientId
  }
}

/**
 * Persist the account's data client id after register/login, replacing the
 * anonymous one so every consumer re-reads under the account's data home once
 * the page reloads. Shares CLIENT_ID_KEY with getStudyClientId — do not fork it.
 */
export function setStudyClientId(value: string) {
  const clientId = value.trim()
  if (!clientId) return
  memoryClientId = clientId
  try {
    window.localStorage.setItem(CLIENT_ID_KEY, clientId)
    storageUnavailable = false
  } catch {
    // Privacy-mode storage can fail; keeping the in-memory id still preserves
    // identity for the active page lifetime.
    storageUnavailable = true
  }
}

/**
 * Starts a genuinely separate anonymous data home after a confirmed logout.
 *
 * Account sessions are the authorization boundary. This identifier remains only
 * a compatibility/data-partition hint for anonymous APIs and must never be
 * treated as proof of identity.
 */
export function rotateStudyClientId() {
  let previous = memoryClientId
  try {
    const stored = window.localStorage.getItem(CLIENT_ID_KEY)?.trim() ?? ''
    if (stored) previous = stored
  } catch {
    // A fresh in-memory value is still preferable when storage is unavailable.
  }

  let clientId = newClientId()
  if (clientId === previous) clientId = newClientId()
  if (clientId === previous) {
    const fallback = `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    clientId = fallback === previous ? `${fallback}-new` : fallback
  }

  memoryClientId = clientId
  try {
    window.localStorage.setItem(CLIENT_ID_KEY, clientId)
    storageUnavailable = false
  } catch {
    // The caller can still use the returned value for this page lifetime.
    storageUnavailable = true
  }
  return clientId
}

function countItemsAddedToday(items: readonly WordbookItem[]) {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const tomorrow = new Date(today)
  tomorrow.setDate(tomorrow.getDate() + 1)

  return items.filter((item) => {
    const addedAt = new Date(item.addedAt).getTime()
    return Number.isFinite(addedAt) && addedAt >= today.getTime() && addedAt < tomorrow.getTime()
  }).length
}

/**
 * Honest offline fallback: only derive values the local wordbook can prove.
 * The home page renders this whenever the backend is absent, empty, or failed.
 */
export function deriveLocalStudySummary(items: readonly WordbookItem[]): StudySummary {
  const now = new Date()
  return {
    date: now.toISOString().slice(0, 10),
    wordbookTotal: items.length,
    addedToday: countItemsAddedToday(items),
    reviewDue: items.length,
    dictationDue: items.length,
    wordbookCount: 0,
    recent: null,
    updatedAt: now.toISOString(),
  }
}

/** The most-recently-updated personal wordbook, or null for an empty list. */
export function mostRecentWordbook(wordbooks: readonly MyWordbook[]): MyWordbook | null {
  let recent: MyWordbook | null = null
  for (const book of wordbooks) {
    if (!recent || book.updatedAt.localeCompare(recent.updatedAt) > 0) recent = book
  }
  return recent
}

/**
 * Real study overview from the backend wordbook system. Numbers follow the
 * word-status lifecycle: review-eligible = learning + review (both need review),
 * dictation-eligible = every studied word (total minus never-studied).
 */
export function summarizeMyWordbooks(wordbooks: readonly MyWordbook[]): StudySummary {
  const now = new Date()
  const recent = mostRecentWordbook(wordbooks)
  const totalWords = wordbooks.reduce((sum, book) => sum + book.wordCount, 0)
  const reviewDue = recent
    ? (recent.reviewDueCount ?? (recent.progress.review + recent.progress.learning))
    : 0
  const dictationDue = recent ? recent.wordCount - recent.progress.unstudied : 0
  return {
    date: now.toISOString().slice(0, 10),
    wordbookTotal: totalWords,
    addedToday: 0,
    reviewDue,
    dictationDue,
    wordbookCount: wordbooks.length,
    recent: recent
      ? {
          title: recent.title,
          reviewDue,
          mastered: recent.progress.mastered,
          unstudied: recent.progress.unstudied,
        }
      : null,
    updatedAt: recent?.updatedAt ?? now.toISOString(),
  }
}
