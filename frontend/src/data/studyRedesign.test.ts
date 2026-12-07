import { describe, expect, it, vi } from 'vitest'
import { isReviewDue } from './reviewSchedule'
import { DEFAULT_DICTATION_STREAK, DEFAULT_STUDY_PREFERENCES, dictationStreakOf, effectiveExerciseTypes } from './studyPreferences'
import { dueLabel } from '../features/flashcards/SyncedFlashcardRound'

describe('study redesign defaults', () => {
  it('maps the untouched legacy exercise default to self-rating only', () => {
    expect(DEFAULT_STUDY_PREFERENCES.modes.new.exerciseTypes).toEqual(['self-rating'])
    expect(DEFAULT_STUDY_PREFERENCES.modes.review.exerciseTypes).toEqual(['self-rating'])
    expect(effectiveExerciseTypes(['self-rating', 'meaning-choice'])).toEqual(['self-rating'])
    expect(effectiveExerciseTypes(['self-rating', 'meaning-choice'], true)).toEqual(['self-rating', 'meaning-choice'])
    expect(effectiveExerciseTypes(['meaning-choice'])).toEqual(['meaning-choice'])
    // The old release appended re-ticked exercises, so the reversed order was a manual choice.
    expect(effectiveExerciseTypes(['meaning-choice', 'self-rating'])).toEqual(['meaning-choice', 'self-rating'])
  })

  it('defaults dictation to two consecutive correct answers', () => {
    expect(DEFAULT_DICTATION_STREAK).toBe(2)
    expect(dictationStreakOf({})).toBe(2)
    expect(dictationStreakOf({ requiredStreak: 1 })).toBe(1)
  })

  it('never treats a 标熟 word as due', () => {
    const word = { level: 2 as const, nextReviewAt: '2026-01-01T00:00:00.000Z' }
    const now = new Date('2026-02-01T00:00:00.000Z')
    expect(isReviewDue(word, now)).toBe(true)
    expect(isReviewDue({ ...word, suspended: true }, now)).toBe(false)
  })

  it('labels the next review from the rating preview', () => {
    const now = Date.parse('2026-03-01T00:00:00.000Z')
    const at = (days: number) => new Date(now + days * 86_400_000).toISOString()
    expect(dueLabel(undefined, now)).toBe('')
    expect(dueLabel(at(0), now)).toBe('今天')
    expect(dueLabel(at(1), now)).toBe('明天')
    expect(dueLabel(at(2), now)).toBe('后天')
    expect(dueLabel(at(9), now)).toBe('9 天后')
    expect(dueLabel(at(90), now)).toBe('3 个月后')
    expect(dueLabel(at(365), now)).toBe('1 年后')
  })

  it('counts learning days, not 24-hour blocks, across a DST change', () => {
    vi.stubEnv('TZ', 'America/New_York')
    try {
      // 04:30 EDT on Oct 31 to 04:00 EST on Nov 1 is 24.5 hours but one learning day.
      expect(dueLabel('2026-11-01T09:00:00.000Z', Date.parse('2026-10-31T08:30:00.000Z'))).toBe('明天')
      // Spring forward: 23 hours, still one learning day.
      expect(dueLabel('2026-03-09T08:00:00.000Z', Date.parse('2026-03-08T09:00:00.000Z'))).toBe('明天')
      // At 03:30 local it is still the previous learning day: 04:00 the same morning is 明天.
      expect(dueLabel('2026-10-31T08:00:00.000Z', Date.parse('2026-10-31T07:30:00.000Z'))).toBe('明天')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
