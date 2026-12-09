import { describe, expect, it } from 'vitest'
import {
  DEFAULT_REVIEW_SCHEDULE,
  isDefaultReviewSchedule,
  isReviewDue,
  levelOf,
  localLearningDay,
  parseReviewSchedule,
  reviewPriority,
  sameReviewSchedule,
  setAccountTimeZone,
} from './reviewSchedule'

describe('adaptive review schedule', () => {
  it('keeps mastered words in long-term review and honors the exact due instant', () => {
    const word = { level: 4 as const, nextReviewAt: '2026-02-03T09:00:00.000Z' }
    expect(isReviewDue(word, new Date('2026-02-03T08:59:59.999Z'))).toBe(false)
    expect(isReviewDue(word, new Date('2026-02-03T09:00:00.000Z'))).toBe(true)
  })

  it('uses the 1/3/7/21-day fallback for rolling deployments with an older server', () => {
    const now = new Date('2026-01-04T09:00:00.000Z')
    expect(isReviewDue({ level: 2, lastStudiedAt: '2026-01-01T09:00:00.000Z' }, now)).toBe(true)
    expect(isReviewDue({ level: 3, lastStudiedAt: '2026-01-01T09:00:00.000Z' }, now)).toBe(false)
  })

  it('falls back from legacy statuses and orders the earliest checkpoint first', () => {
    expect(levelOf({ status: 'mastered' })).toBe(3)
    expect(reviewPriority({ level: 2, nextReviewAt: '2026-01-05T09:00:00.000Z' }))
      .toBeLessThan(reviewPriority({ level: 2, nextReviewAt: '2026-01-12T09:00:00.000Z' }))
  })

  it('validates monotonic custom plans and uses them for legacy due-date fallback', () => {
    const custom = {
      learningDays: 2,
      familiarDays: 5,
      masteredDays: 10,
      expertDays: 30,
      lapseDays: 2,
      maxDays: 45,
    }
    expect(parseReviewSchedule(custom)).toEqual(custom)
    expect(parseReviewSchedule({ ...custom, familiarDays: 1 })).toBeNull()
    expect(parseReviewSchedule({ ...custom, maxDays: 0 })).toBeNull()
    expect(isReviewDue(
      { level: 2, lastStudiedAt: '2026-01-01T09:00:00.000Z' },
      new Date('2026-01-05T09:00:00.000Z'),
      custom,
    )).toBe(false)
    expect(isReviewDue(
      { level: 2, lastStudiedAt: '2026-01-01T09:00:00.000Z' },
      new Date('2026-01-06T09:00:00.000Z'),
      custom,
    )).toBe(true)
    expect(isDefaultReviewSchedule(custom)).toBe(false)
    expect(isDefaultReviewSchedule(DEFAULT_REVIEW_SCHEDULE)).toBe(true)
    expect(sameReviewSchedule(custom, { ...custom })).toBe(true)
  })
})

describe('learning days in the account zone (review 2, P2-1)', () => {
  it('counts days by the zone the server schedules in, whatever the browser zone is', () => {
    // 18:00 in Shanghai; the server put the next three dues at 04:00 Shanghai on the following days.
    const now = Date.parse('2026-10-02T10:00:00.000Z')
    const dues = ['2026-10-02T20:00:00.000Z', '2026-10-03T20:00:00.000Z', '2026-10-04T20:00:00.000Z'].map(Date.parse)
    try {
      setAccountTimeZone('Asia/Shanghai')
      expect(dues.map((due) => localLearningDay(due) - localLearningDay(now))).toEqual([1, 2, 3])
      setAccountTimeZone('America/New_York')
      // 06:00 / 16:00 New York: the day before 04:00 is still the previous learning day.
      expect(localLearningDay(Date.parse('2026-10-02T07:59:00.000Z')) - localLearningDay(Date.parse('2026-10-02T08:00:00.000Z'))).toBe(-1)
    } finally {
      setAccountTimeZone(null)
    }
  })

  it('ignores an invalid zone and keeps the browser zone', () => {
    const now = Date.parse('2026-10-02T10:00:00.000Z')
    const browserDay = localLearningDay(now)
    try {
      setAccountTimeZone('Mars/Olympus')
      expect(localLearningDay(now)).toBe(browserDay)
    } finally {
      setAccountTimeZone(null)
    }
  })
})
