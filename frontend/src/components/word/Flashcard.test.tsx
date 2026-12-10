import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { WordbookItem } from '../../domain/types'
import { Flashcard } from './Flashcard'
import { MeaningList } from './MeaningList'

const item = {
  id: 'w1',
  word: 'abandon',
  phonetic: '/əˈbændən/',
  meanings: [
    { pos: 'verb', definition: 'forsake, leave behind', example: 'We abandoned the old car in the empty parking lot' },
    { pos: 'verb', definition: 'stop maintaining', example: 'the ship was left to drift' },
  ],
  zhMeaning: 'vt. 放弃, 抛弃, 遗弃',
  source: 'backend',
} as unknown as WordbookItem
const preferences = { meaningPreference: 'zh' as const, showExamples: true, showPhonetic: true, autoPlayAudio: false }

describe('Flashcard', () => {
  it('shows example sentences that use the word under a Chinese gloss, only once flipped', () => {
    const back = renderToStaticMarkup(createElement(Flashcard, { item, flipped: true, onFlip: () => {}, preferences }))
    expect(back).toContain('例句')
    expect(back).toContain('<strong>abandoned</strong>')
    expect(back).not.toContain('left to drift')
    const front = renderToStaticMarkup(createElement(Flashcard, { item, flipped: false, onFlip: () => {}, preferences }))
    expect(front).not.toContain('例句')
  })

  it('leaves examples out when the learner turned them off', () => {
    const html = renderToStaticMarkup(createElement(Flashcard, { item, flipped: true, onFlip: () => {}, preferences: { ...preferences, showExamples: false } }))
    expect(html).not.toContain('例句')
  })
})

describe('MeaningList', () => {
  it('does not label a whole Chinese gloss with a pseudo part of speech', () => {
    const html = renderToStaticMarkup(createElement(MeaningList, { meanings: [{ pos: '中文', definition: 'n. 书, 书籍' }] }))
    expect(html).not.toContain('中文')
    expect(html).toContain('n. ')
  })
})
