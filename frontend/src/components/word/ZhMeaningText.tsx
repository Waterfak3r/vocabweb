import { Fragment, memo, useMemo } from 'react'
import { parseZhMeaning } from '../../domain/zhMeaningEmphasis'

export type ZhMeaningTextProps = {
  text: string
  /** One running line (list rows, summaries) instead of one row per part of speech. */
  inline?: boolean
  className?: string
}

/**
 * A Chinese gloss with its main senses in bold and everything else in regular weight (rule in
 * `domain/zhMeaningEmphasis`). Spans only, so it can sit inside a `<p>`, `<small>` or button.
 */
export const ZhMeaningText = memo(function ZhMeaningText({ text, inline = false, className }: ZhMeaningTextProps) {
  const lines = useMemo(() => parseZhMeaning(text), [text])
  return (
    <span className={`zh-meaning${inline ? ' zh-meaning-inline' : ''}${className ? ` ${className}` : ''}`}>
      {lines.map((line, index) => (
        <Fragment key={index}>
          {inline && index > 0 ? ' ' : null}
          <span className="zh-meaning-line">
            {line.label && <span className="zh-meaning-label">{line.label}</span>}
            {line.segments.map((segment, segmentIndex) => segment.primary
              ? <strong key={segmentIndex}>{segment.text}</strong>
              : <Fragment key={segmentIndex}>{segment.text}</Fragment>)}
          </span>
        </Fragment>
      ))}
    </span>
  )
})

const HAS_HAN = /[㐀-鿿]/

/** Chinese text gets the emphasis; English definitions carry no per-sense usage data and stay plain. */
export function MeaningText({ text, inline }: { text: string; inline?: boolean }) {
  return HAS_HAN.test(text) ? <ZhMeaningText text={text} inline={inline} /> : <>{text}</>
}
