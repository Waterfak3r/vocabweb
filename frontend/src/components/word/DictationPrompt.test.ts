import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { characterMask, DictationPrompt, maskWordInExample, spellingCharacters } from './DictationPrompt'

describe('spellingCharacters', () => {
  it('marks only the letters that differ at the same position', () => {
    expect(spellingCharacters('recieve', 'receive')).toEqual([
      { character: 'r', incorrect: false },
      { character: 'e', incorrect: false },
      { character: 'c', incorrect: false },
      { character: 'i', incorrect: true },
      { character: 'e', incorrect: true },
      { character: 'v', incorrect: false },
      { character: 'e', incorrect: false },
    ])
  })

  it('marks characters typed beyond the expected word', () => {
    expect(spellingCharacters('wordx', 'word').at(-1)).toEqual({ character: 'x', incorrect: true })
  })
})

describe('characterMask', () => {
  it('hides letters while preserving apostrophes and hyphens', () => {
    expect(characterMask("mother-in-law")).toBe('□□□□□□-□□-□□□')
    expect(characterMask("don't")).toBe("□□□'□")
  })
})

describe('DictationPrompt actions', () => {
  it('renders a skip action while the learner is answering', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null } })
    try {
      const html = renderToStaticMarkup(createElement(DictationPrompt, {
        item: {
          id: 'word-1',
          word: 'resilient',
          phonetic: '/rɪˈzɪliənt/',
          meanings: [{ pos: 'adjective', definition: 'Able to recover.' }],
          source: 'user',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
        answer: '',
        onAnswerChange: () => undefined,
        onSubmit: () => undefined,
        onSkip: () => undefined,
        onNext: () => undefined,
        onPlay: () => undefined,
        phase: 'prompt',
        grade: null,
        isLast: false,
      }))

      expect(html).toContain('>跳过</button>')
      expect(html).toContain('>提交</button>')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('describes a skip as neutral feedback', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null } })
    try {
      const html = renderToStaticMarkup(createElement(DictationPrompt, {
        item: {
          id: 'word-1',
          word: 'resilient',
          phonetic: '/rɪˈzɪliənt/',
          meanings: [{ pos: 'adjective', definition: 'Able to recover.' }],
          source: 'user',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
        answer: '',
        onAnswerChange: () => undefined,
        onSubmit: () => undefined,
        onSkip: () => undefined,
        onNext: () => undefined,
        onPlay: () => undefined,
        phase: 'feedback',
        grade: 'skipped',
        isLast: false,
        currentStreak: 2,
      }))

      expect(html).toContain('已跳过本题')
      expect(html).toContain('本次不计错误，也不会中断连续正确')
      expect(html).not.toContain('连续正确次数已归零')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('never leaks the answer in aria-label or prompt examples, removes duplicate replay, and avoids duplicate feedback hints', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => null } })
    try {
      const promptHtml = renderToStaticMarkup(createElement(DictationPrompt, {
        item: {
          id: 'word-1',
          word: 'abandon',
          phonetic: '/əˈbændən/',
          meanings: [{ pos: 'verb', definition: 'To leave behind.', example: 'They abandoned the plan and refused to abandon hope.' }],
          source: 'user',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
        answer: '',
        onAnswerChange: () => undefined,
        onSubmit: () => undefined,
        onSkip: () => undefined,
        onNext: () => undefined,
        onPlay: () => undefined,
        phase: 'prompt',
        grade: null,
        isLast: false,
        preferences: {
          meaningPreference: 'en',
          showExamples: true,
          showPhonetic: true,
          underlineMistakes: true,
          autoPlayAudio: true,
          showMeaning: true,
          showCharacterMask: true,
        },
      }))

      expect(promptHtml).toContain('aria-label="播放本题发音"')
      expect(promptHtml).not.toContain('播放第 abandon 题发音')
      expect(promptHtml).not.toContain('再播一次')
      expect(promptHtml).toContain('They ____ the plan and refused to ____ hope.')
      expect(promptHtml).not.toContain('abandoned')

      const feedbackHtml = renderToStaticMarkup(createElement(DictationPrompt, {
        item: {
          id: 'word-1',
          word: 'abandon',
          phonetic: '/əˈbændən/',
          meanings: [{ pos: 'verb', definition: 'To leave behind.', example: 'They abandoned the plan.' }],
          source: 'user',
          addedAt: '2026-01-01T00:00:00.000Z',
        },
        answer: 'abandon',
        onAnswerChange: () => undefined,
        onSubmit: () => undefined,
        onSkip: () => undefined,
        onNext: () => undefined,
        onPlay: () => undefined,
        phase: 'feedback',
        grade: 'correct',
        isLast: false,
        currentStreak: 1,
        preferences: {
          meaningPreference: 'en',
          showExamples: true,
          showPhonetic: true,
          underlineMistakes: true,
          autoPlayAudio: true,
          showMeaning: true,
          showCharacterMask: true,
        },
      }))

      expect(feedbackHtml).not.toContain('dictation-prompt-hints')
      expect(feedbackHtml.match(/\/əˈbændən\//g)).toHaveLength(1)
      expect(feedbackHtml).toContain('They abandoned the plan.')
      expect(maskWordInExample('She studies hard every day.', 'study')).toBe('She ____ hard every day.')
      expect(maskWordInExample('The bus stopped and we were stopping.', 'stop')).toBe('The bus ____ and we were ____.')
      expect(maskWordInExample('We planned a trip while planning ahead.', 'plan')).toBe('We ____ a trip while ____ ahead.')
      expect(maskWordInExample('They equipped the lab well.', 'equip')).toBe('They ____ the lab well.')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
