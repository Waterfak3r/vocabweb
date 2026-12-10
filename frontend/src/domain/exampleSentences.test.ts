import { describe, expect, it } from 'vitest'
import { highlightWord, pickExamples } from './exampleSentences'

const meaning = (example?: string) => ({ pos: 'noun', definition: 'x', ...(example ? { example } : {}) })

describe('pickExamples', () => {
  it('keeps dictionary order, skips examples that do not use the word, and stops at the limit', () => {
    const picked = pickExamples({
      word: 'aboard',
      meanings: [
        meaning('a typical household circuit carries 15 to 50 amps'),
        meaning("Bill's been aboard for three years now"),
        meaning(),
        meaning('anchored close aboard another ship'),
        meaning('all aboard! the train is leaving'),
      ],
    })
    expect(picked).toEqual(["Bill's been aboard for three years now", 'anchored close aboard another ship'])
  })

  it('matches inflections, ignores case and duplicates, and drops fragments and essays', () => {
    const picked = pickExamples({
      word: 'abandon',
      meanings: [
        meaning('Abandoned'),
        meaning('They abandoned the car in the snow'),
        meaning('they abandoned the car in the snow'),
        meaning(`She is abandoning ${'a very long clause '.repeat(10)}`),
        meaning('He abandons hope easily'),
      ],
    }, 3)
    expect(picked).toEqual(['They abandoned the car in the snow', 'He abandons hope easily'])
  })

  it('does not match the word inside another word', () => {
    expect(pickExamples({ word: 'able', meanings: [meaning('a capable and reliable worker')] })).toEqual([])
  })
})

describe('highlightWord', () => {
  it('splits out each use of the word', () => {
    expect(highlightWord('Run, then running again', 'run')).toEqual([
      { text: 'Run', match: true },
      { text: ', then ', match: false },
      { text: 'running', match: true },
      { text: ' again', match: false },
    ])
  })
})
