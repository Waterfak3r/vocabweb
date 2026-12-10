import { memo, useMemo } from 'react'
import { highlightWord, pickExamples } from '../../domain/exampleSentences'
import type { WordMeaning } from '../../domain/types'

export type ExampleSentencesProps = {
  word: string
  meanings: readonly WordMeaning[]
  limit?: number
}

/** Up to `limit` dictionary example sentences that use the word, with the word in bold. */
export const ExampleSentences = memo(function ExampleSentences({ word, meanings, limit = 2 }: ExampleSentencesProps) {
  const examples = useMemo(() => pickExamples({ word, meanings }, limit), [word, meanings, limit])
  if (!examples.length) return null
  return (
    <span className="word-examples" lang="en">
      <span className="word-examples-label" lang="zh-CN">例句</span>
      {examples.map((example) => (
        <span className="word-example" key={example}>
          {highlightWord(example, word).map((segment, index) => segment.match
            ? <strong key={index}>{segment.text}</strong>
            : <span key={index}>{segment.text}</span>)}
        </span>
      ))}
    </span>
  )
})
