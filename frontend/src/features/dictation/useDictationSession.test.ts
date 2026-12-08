import { describe, expect, it } from 'vitest'
import {
  advanceDictationAttempt,
  advanceDictationStreak,
  dictationAttemptCounts,
  restoreDictationProgress,
  skippedDictationAnswer,
} from './useDictationSession'

describe('dictation consecutive pass rule', () => {
  it('passes on the second consecutive correct attempt by default', () => {
    expect(advanceDictationStreak(0, true)).toEqual({ streak: 1, passed: false })
    expect(advanceDictationStreak(1, true)).toEqual({ streak: 2, passed: true })
  })

  it('follows the configured streak', () => {
    expect(advanceDictationStreak(0, true, 1)).toEqual({ streak: 1, passed: true })
    expect(advanceDictationStreak(1, true, 3)).toEqual({ streak: 2, passed: false })
    expect(advanceDictationStreak(2, true, 3)).toEqual({ streak: 3, passed: true })
  })

  it('resets immediately after an incorrect attempt', () => {
    expect(advanceDictationStreak(2, false)).toEqual({ streak: 0, passed: false })
  })

  it('records a skip as a neutral outcome', () => {
    expect(skippedDictationAnswer({ id: 'word-1', word: 'resilient' })).toEqual({
      itemId: 'word-1',
      word: 'resilient',
      given: '',
      grade: 'skipped',
    })
    expect(advanceDictationAttempt(1, 'skipped')).toEqual({ streak: 1, passed: false })
  })

  it('separates skips from answered attempts and errors', () => {
    expect(dictationAttemptCounts([
      { itemId: 'word-1', word: 'resilient', given: '', grade: 'skipped' },
      { itemId: 'word-1', word: 'resilient', given: 'resilent', grade: 'incorrect' },
      { itemId: 'word-1', word: 'resilient', given: 'resilient', grade: 'correct' },
    ])).toEqual({ attempts: 2, incorrect: 1, skipped: 1 })
  })
})

describe('saved dictation progress', () => {
  const item = (id: string) => ({ id, word: id, phonetic: '', meanings: [], source: 'user' as const, addedAt: '2026-01-01T00:00:00.000Z' })
  it('restores against the current word list and drops deleted words', () => {
    const restored = restoreDictationProgress({
      deckIds: ['a', 'b', 'gone'],
      queueIds: ['b', 'gone'],
      streaks: { a: 2, b: 1, gone: 1 },
      passedIds: ['a'],
      troubleIds: ['b'],
      answers: [{ itemId: 'a', word: 'a', given: 'a', grade: 'correct' }, { itemId: 'gone', word: 'gone', given: '', grade: 'skipped' }],
      savedAt: new Date().toISOString(),
    }, [item('a'), item('b')])
    expect(restored?.deck.map((entry) => entry.id)).toEqual(['a', 'b'])
    expect(restored?.queue.map((entry) => entry.id)).toEqual(['b'])
    expect(restored?.streaks).toEqual({ a: 2, b: 1 })
    expect(restored?.answers).toHaveLength(1)
  })

  it('does not ask again for a word that passed just before the window closed', () => {
    // Closed on the feedback screen: the word already passed but was still at the queue head.
    const restored = restoreDictationProgress({
      deckIds: ['a', 'b'], queueIds: ['a', 'b'], streaks: { a: 2 }, passedIds: ['a'], troubleIds: [],
      answers: [{ itemId: 'a', word: 'a', given: 'a', grade: 'correct' }], savedAt: new Date().toISOString(),
    }, [item('a'), item('b')])
    expect(restored?.queue.map((entry) => entry.id)).toEqual(['b'])
  })

  it('ignores progress whose words are all gone', () => {
    expect(restoreDictationProgress({
      deckIds: ['gone'], queueIds: ['gone'], streaks: {}, passedIds: [], troubleIds: [], answers: [], savedAt: new Date().toISOString(),
    }, [item('a')])).toBeNull()
  })
})
