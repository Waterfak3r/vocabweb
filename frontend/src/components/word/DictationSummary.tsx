import type { WordbookItem } from '../../domain/types'
import { firstAvailableMeaning, type MeaningLanguagePreference } from '../../domain/meaningSelection'
import { Button } from '../ui/Button'
import { MeaningText } from './ZhMeaningText'

export type DictationSummaryProps = {
  total: number
  correct: number
  wrong: WordbookItem[]
  attempts?: number
  incorrect?: number
  skipped?: number
  meaningPreference?: MeaningLanguagePreference
  onRetryAll: () => void
  onRetryWrong: () => void
}

export function DictationSummary({
  total,
  correct,
  wrong,
  attempts = total,
  incorrect = wrong.length,
  skipped = 0,
  meaningPreference = 'zh',
  onRetryAll,
  onRetryWrong,
}: DictationSummaryProps) {
  return (
    <div className="dictation-summary">
      <p className="marginal">本轮结束</p>
      <p className="dictation-score">
        过关 <strong>{correct}</strong> 词，共 {total} 词
      </p>
      <p className="dictation-summary-meta">
        共作答 {attempts} 次，错误 {incorrect} 次{skipped > 0 ? `，跳过 ${skipped} 次` : ''}
      </p>

      {wrong.length > 0 && (
        <div className="dictation-wrong">
          <p className="marginal">错词</p>
          <ul className="dictation-wrong-list">
            {wrong.map((item) => {
              const meaning = firstAvailableMeaning(item, meaningPreference)
              return (
                <li className="dictation-wrong-row" key={item.id}>
                  <span className="dictation-wrong-word">{item.word}</span>
                  {meaning && (
                  <span className="dictation-wrong-gloss">
                    <MeaningText text={meaning.definition} inline />
                  </span>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <div className="dictation-summary-actions">
        {wrong.length > 0 && (
          <Button variant="primary" onClick={onRetryWrong}>
            再写一遍错词
          </Button>
        )}
        <Button variant={wrong.length > 0 ? 'secondary' : 'primary'} onClick={onRetryAll}>
          全部重来
        </Button>
      </div>
    </div>
  )
}
