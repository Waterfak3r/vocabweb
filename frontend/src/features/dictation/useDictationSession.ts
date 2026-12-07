import { useCallback, useEffect, useMemo, useState } from 'react'
import { gradeAnswer, shuffled } from '../../domain/score'
import type { DictationAnswer, DictationGrade, WordbookItem } from '../../domain/types'
import { safeLocalStorage, storageKey } from '../../lib/storage'

export type DictationPhase = 'prompt' | 'feedback' | 'summary'
/** Default consecutive correct spellings that finish a word (configurable 1-3). */
export const REQUIRED_DICTATION_STREAK = 2

export type DictationSession = {
  deck: WordbookItem[]
  current: WordbookItem | undefined
  index: number
  isLast: boolean
  phase: DictationPhase
  answer: string
  answers: DictationAnswer[]
  inputError: string
  correctCount: number
  passedCount: number
  remainingCount: number
  currentStreak: number
  requiredStreak: number
  attemptCount: number
  incorrectCount: number
  skippedCount: number
  wrongDeck: WordbookItem[]
  /** True when this session continued a saved, unfinished one. */
  resumed: boolean
  setAnswer: (value: string) => void
  submit: () => void
  skip: () => void
  next: () => void
  retryAll: () => void
  retryWrong: () => void
}

export type DictationGradeReporter = (word: string, correct: boolean) => void

export function advanceDictationStreak(current: number, correct: boolean, required = REQUIRED_DICTATION_STREAK) {
  const streak = correct ? Math.min(required, current + 1) : 0
  return { streak, passed: correct && streak === required }
}

export function advanceDictationAttempt(current: number, grade: DictationGrade, required = REQUIRED_DICTATION_STREAK) {
  if (grade === 'skipped') return { streak: current, passed: false }
  return advanceDictationStreak(current, grade === 'correct', required)
}

/** What survives closing the dictation window: ids only, re-resolved against the word list. */
export type SavedDictationProgress = {
  deckIds: string[]
  queueIds: string[]
  streaks: Record<string, number>
  passedIds: string[]
  troubleIds: string[]
  answers: DictationAnswer[]
  savedAt: string
}

const SAVED_PROGRESS_TTL_MS = 7 * 86_400_000

export function dictationProgressKey(wordbookId: string) {
  return storageKey(`dictation-progress-${wordbookId}`, 1)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

export function readDictationProgress(key: string, storage = safeLocalStorage()): SavedDictationProgress | null {
  try {
    const parsed = JSON.parse(storage?.getItem(key) ?? 'null') as unknown
    if (
      typeof parsed !== 'object' || parsed === null
      || !isStringArray((parsed as SavedDictationProgress).deckIds)
      || !isStringArray((parsed as SavedDictationProgress).queueIds)
      || !isStringArray((parsed as SavedDictationProgress).passedIds)
      || !isStringArray((parsed as SavedDictationProgress).troubleIds)
      || typeof (parsed as SavedDictationProgress).streaks !== 'object'
      || !Array.isArray((parsed as SavedDictationProgress).answers)
      || typeof (parsed as SavedDictationProgress).savedAt !== 'string'
    ) return null
    const saved = parsed as SavedDictationProgress
    if (!(Date.now() - Date.parse(saved.savedAt) < SAVED_PROGRESS_TTL_MS)) return null
    return saved
  } catch {
    return null
  }
}

function writeDictationProgress(key: string, progress: SavedDictationProgress | null, storage = safeLocalStorage()) {
  try {
    if (progress) storage?.setItem(key, JSON.stringify(progress))
    else storage?.removeItem(key)
  } catch {
    // Private mode: progress simply lives as long as the window.
  }
}

/** Rebuild a saved session from the current word list; words deleted meanwhile are dropped. */
export function restoreDictationProgress(saved: SavedDictationProgress | null, pool: readonly WordbookItem[]) {
  if (!saved) return null
  const byId = new Map(pool.map((item) => [item.id, item]))
  const deck = saved.deckIds.flatMap((id) => byId.get(id) ?? [])
  // A word that passed on the feedback screen is still at the queue head until 继续; skip it.
  const passed = new Set(saved.passedIds)
  const queue = saved.queueIds.filter((id) => !passed.has(id)).flatMap((id) => byId.get(id) ?? [])
  if (!deck.length || !queue.length) return null
  const known = new Set(deck.map((item) => item.id))
  return {
    deck,
    queue,
    streaks: Object.fromEntries(Object.entries(saved.streaks).filter(([id, value]) => known.has(id) && typeof value === 'number')),
    passedIds: saved.passedIds.filter((id) => known.has(id)),
    troubleIds: saved.troubleIds.filter((id) => known.has(id)),
    answers: saved.answers.filter((answer) => known.has(answer.itemId)),
  }
}

export type DictationSessionOptions = {
  requiredStreak?: number
  /** localStorage key for resumable progress; omit to keep progress in memory only. */
  persistKey?: string
  /** Words a saved session may refer to (defaults to `items`). */
  pool?: readonly WordbookItem[]
}

export function dictationAttemptCounts(answers: readonly DictationAnswer[]) {
  return answers.reduce((counts, answer) => {
    if (answer.grade === 'skipped') counts.skipped += 1
    else {
      counts.attempts += 1
      if (answer.grade === 'incorrect') counts.incorrect += 1
    }
    return counts
  }, { attempts: 0, incorrect: 0, skipped: 0 })
}

export function skippedDictationAnswer(
  item: Pick<WordbookItem, 'id' | 'word'>,
): DictationAnswer {
  return {
    itemId: item.id,
    word: item.word,
    given: '',
    grade: 'skipped',
  }
}

/** A word passes after `requiredStreak` consecutive correct attempts; progress can survive closing. */
export function useDictationSession(
  items: readonly WordbookItem[],
  onGrade?: DictationGradeReporter,
  options: DictationSessionOptions = {},
): DictationSession {
  const required = Math.max(1, Math.min(3, Math.round(options.requiredStreak ?? REQUIRED_DICTATION_STREAK)))
  const { persistKey } = options
  const [restored] = useState(() => persistKey ? restoreDictationProgress(readDictationProgress(persistKey), options.pool ?? items) : null)
  const [deck, setDeck] = useState<WordbookItem[]>(() => restored?.deck ?? shuffled(items))
  const [queue, setQueue] = useState<WordbookItem[]>(() => restored?.queue ?? deck)
  const [phase, setPhase] = useState<DictationPhase>('prompt')
  const [answer, setAnswerState] = useState('')
  const [answers, setAnswers] = useState<DictationAnswer[]>(() => restored?.answers ?? [])
  const [inputError, setInputError] = useState('')
  const [streaks, setStreaks] = useState<Record<string, number>>(() => restored?.streaks ?? {})
  const [passedIds, setPassedIds] = useState<string[]>(() => restored?.passedIds ?? [])
  const [troubleIds, setTroubleIds] = useState<string[]>(() => restored?.troubleIds ?? [])
  const [lastPassed, setLastPassed] = useState(false)

  useEffect(() => {
    if (!persistKey) return
    // Finished sessions are cleared so the next visit starts a fresh deck.
    writeDictationProgress(persistKey, phase === 'summary' || queue.length === 0 ? null : {
      deckIds: deck.map((item) => item.id),
      queueIds: queue.map((item) => item.id),
      streaks,
      passedIds,
      troubleIds,
      answers: answers.slice(-200),
      savedAt: new Date().toISOString(),
    })
  }, [answers, deck, passedIds, persistKey, phase, queue, streaks, troubleIds])

  const current = queue[0]
  const currentStreak = current ? streaks[current.id] ?? 0 : 0
  const isLast = phase === 'feedback' && lastPassed && queue.length === 1

  const setAnswer = useCallback((value: string) => {
    setAnswerState(value)
    setInputError('')
  }, [])

  const finishAttempt = useCallback((attempt: DictationAnswer) => {
    if (!current || phase !== 'prompt') return
    const grade = attempt.grade
    const { streak: nextStreak, passed } = advanceDictationAttempt(
      streaks[current.id] ?? 0,
      grade,
      required,
    )
    setAnswers((list) => [...list, attempt])
    setStreaks((value) => ({ ...value, [current.id]: nextStreak }))
    setLastPassed(passed)
    if (passed) setPassedIds((ids) => ids.includes(current.id) ? ids : [...ids, current.id])
    if (grade === 'incorrect') setTroubleIds((ids) => ids.includes(current.id) ? ids : [...ids, current.id])
    setPhase('feedback')
    try {
      if (passed) onGrade?.(current.word, true)
      else if (grade === 'incorrect') onGrade?.(current.word, false)
    } catch {
      // Local grading remains available when reporting is offline.
    }
  }, [current, onGrade, phase, required, streaks])

  const submit = useCallback(() => {
    if (!current || phase !== 'prompt') return
    if (!answer.trim()) {
      setInputError('先写下你听到的拼写。')
      return
    }
    finishAttempt({
      itemId: current.id,
      word: current.word,
      given: answer.trim(),
      grade: gradeAnswer(answer, current),
    })
  }, [answer, current, finishAttempt, phase])

  const skip = useCallback(() => {
    if (!current || phase !== 'prompt') return
    finishAttempt(skippedDictationAnswer(current))
  }, [current, finishAttempt, phase])

  const next = useCallback(() => {
    if (phase !== 'feedback' || !current) return
    const nextQueue = lastPassed ? queue.slice(1) : [...queue.slice(1), current]
    setQueue(nextQueue)
    setAnswerState('')
    setInputError('')
    setLastPassed(false)
    setPhase(nextQueue.length ? 'prompt' : 'summary')
  }, [current, lastPassed, phase, queue])

  const startDeck = useCallback((nextItems: WordbookItem[]) => {
    const nextDeck = shuffled(nextItems)
    setDeck(nextDeck)
    setQueue(nextDeck)
    setPhase(nextDeck.length ? 'prompt' : 'summary')
    setAnswerState('')
    setAnswers([])
    setInputError('')
    setStreaks({})
    setPassedIds([])
    setTroubleIds([])
    setLastPassed(false)
  }, [])

  const retryAll = useCallback(() => startDeck([...items]), [items, startDeck])
  const wrongDeck = useMemo(() => deck.filter((item) => troubleIds.includes(item.id)), [deck, troubleIds])
  const retryWrong = useCallback(() => {
    if (wrongDeck.length) startDeck(wrongDeck)
  }, [startDeck, wrongDeck])

  const {
    attempts: attemptCount,
    incorrect: incorrectCount,
    skipped: skippedCount,
  } = dictationAttemptCounts(answers)
  return useMemo(() => ({
    deck,
    current,
    index: passedIds.length,
    isLast,
    phase,
    answer,
    answers,
    inputError,
    correctCount: passedIds.length,
    passedCount: passedIds.length,
    remainingCount: queue.length,
    currentStreak,
    requiredStreak: required,
    attemptCount,
    incorrectCount,
    skippedCount,
    wrongDeck,
    resumed: restored !== null,
    setAnswer,
    submit,
    skip,
    next,
    retryAll,
    retryWrong,
  }), [answer, answers, attemptCount, current, currentStreak, deck, incorrectCount, inputError, isLast, next, passedIds.length, phase, queue.length, required, restored, retryAll, retryWrong, setAnswer, skip, skippedCount, submit, wrongDeck])
}
