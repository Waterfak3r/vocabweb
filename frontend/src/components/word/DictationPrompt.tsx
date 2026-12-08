import { useEffect, useId, useRef, type FormEvent } from 'react'
import type { EnglishAccent } from '../../data/pronunciationPreferences'
import type { DictationDisplayPreferences } from '../../data/studyPreferences'
import { selectPreferredMeanings } from '../../domain/meaningSelection'
import type { DictationGrade, WordbookItem } from '../../domain/types'
import { Button } from '../ui/Button'
import { MeaningList } from './MeaningList'
import { PronounceButton } from './PronounceButton'

export type DictationPromptProps = {
  item: WordbookItem
  answer: string
  onAnswerChange: (value: string) => void
  onSubmit: () => void
  onSkip: () => void
  onNext: () => void
  onPlay: () => void
  phase: 'prompt' | 'feedback'
  grade: DictationGrade | null
  error?: string
  isLast: boolean
  currentStreak?: number
  requiredStreak?: number
  preferences?: DictationDisplayPreferences
  accent?: EnglishAccent
}

export function spellingCharacters(given: string, expected: string) {
  return Array.from(given).map((character, index) => ({
    character,
    incorrect: character.toLocaleLowerCase() !== Array.from(expected)[index]?.toLocaleLowerCase(),
  }))
}

export function characterMask(word: string) {
  return Array.from(word).map((character) => /[a-z]/i.test(character) ? '□' : character).join('')
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Mask the target word (and common English inflections) inside an example sentence before grading. */
export function maskWordInExample(example: string, word: string): string {
  const trimmed = word.trim()
  if (!trimmed) return example
  const variants = new Set<string>([trimmed])
  if (/^[a-z]+$/i.test(trimmed) && trimmed.length >= 3) {
    variants.add(`${trimmed}s`)
    variants.add(`${trimmed}es`)
    variants.add(`${trimmed}ed`)
    variants.add(`${trimmed}ing`)
    variants.add(`${trimmed}d`)
    if (/(?:[^aeiou]|qu)[aeiou][bcdfghjklmnpqrstvwz]$/i.test(trimmed)) {
      const doubled = `${trimmed}${trimmed.slice(-1)}`
      variants.add(`${doubled}ed`)
      variants.add(`${doubled}ing`)
    }
    if (trimmed.endsWith('e') && trimmed.length >= 4) {
      const stem = trimmed.slice(0, -1)
      variants.add(`${stem}ing`)
      variants.add(`${stem}ed`)
    } else if (trimmed.endsWith('y') && trimmed.length >= 4) {
      const stem = trimmed.slice(0, -1)
      variants.add(`${stem}ies`)
      variants.add(`${stem}ied`)
    }
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length).map(escapeRegExp)
  const pattern = new RegExp(`(?<![A-Za-z])(?:${ordered.join('|')})(?![A-Za-z])`, 'gi')
  return example.replace(pattern, '____')
}

function DictationSpellingField({
  value,
  expected,
  onChange,
  error,
  readOnly,
  underlineMistakes,
  inputRef,
}: {
  value: string
  expected: string
  onChange: (value: string) => void
  error?: string
  readOnly: boolean
  underlineMistakes: boolean
  inputRef: React.RefObject<HTMLInputElement | null>
}) {
  const id = useId()
  const errorId = `${id}-error`
  const live = !readOnly && underlineMistakes && value.length > 0
  return (
    <div className={`field ${error ? 'field-error-state' : ''}`}>
      <label className="field-label" htmlFor={id}>你的拼写</label>
      <div className={`dictation-live-input ${live ? 'is-live' : ''}`}>
        {live && (
          <span className="dictation-input-overlay" aria-hidden="true">
            {spellingCharacters(value, expected).map(({ character, incorrect }, index) => (
              <span className={incorrect ? 'incorrect-letter' : ''} key={`${character}-${index}`}>
                {character}
              </span>
            ))}
          </span>
        )}
        <input
          id={id}
          ref={inputRef}
          className="field-input field-input-mono"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-invalid={Boolean(error)}
          aria-describedby={error ? errorId : undefined}
          placeholder="输入听到的单词"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          readOnly={readOnly}
          autoFocus
        />
      </div>
      {error && <p className="field-error" id={errorId} role="alert">{error}</p>}
    </div>
  )
}

export function DictationPrompt({
  item,
  answer,
  onAnswerChange,
  onSubmit,
  onSkip,
  onNext,
  onPlay,
  phase,
  grade,
  error,
  isLast,
  currentStreak = 0,
  requiredStreak = 3,
  accent,
  preferences = {
    meaningPreference: 'zh',
    showExamples: true,
    showPhonetic: false,
    underlineMistakes: true,
    autoPlayAudio: true,
    showMeaning: false,
    showCharacterMask: true,
  },
}: DictationPromptProps) {
  const inputRef = useRef<HTMLInputElement>(null)

  // The same input is reused across cards, so autoFocus only fires once;
  // refocus whenever a new card starts answering so Enter keeps working.
  useEffect(() => {
    if (phase === 'prompt') inputRef.current?.focus()
  }, [phase, item.id])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (phase === 'prompt') onSubmit()
    else onNext()
  }

  const preferredMeanings = selectPreferredMeanings(item, preferences.meaningPreference)
  const promptMeanings = phase === 'prompt'
    ? preferredMeanings.map((meaning) => (
      meaning.example
        ? { ...meaning, example: maskWordInExample(meaning.example, item.word) }
        : meaning
    ))
    : preferredMeanings

  return (
    <form className="dictation" onSubmit={handleSubmit} noValidate>
      <div className="dictation-hear">
        <p className="marginal">听发音，写下单词</p>
        <p className="dictation-streak" aria-live="polite">连续正确 {currentStreak} / {requiredStreak}</p>
        <div className="dictation-play">
          <PronounceButton
            word={item.word}
            rate={0.78}
            accent={accent}
            label="播放本题发音"
          />
        </div>
        {phase === 'prompt' && (preferences.showPhonetic || preferences.showMeaning) && (
          <div className="dictation-prompt-hints">
            {preferences.showPhonetic && item.phonetic && <p className="dictation-answer-phonetic">{item.phonetic}</p>}
            {preferences.showMeaning && (
              <MeaningList
                meanings={promptMeanings}
                showExamples={preferences.showExamples}
              />
            )}
          </div>
        )}
        {phase === 'prompt' && preferences.showCharacterMask && (
          <p className="dictation-character-mask" aria-label={`答案由 ${Array.from(item.word).filter((character) => /[a-z]/i.test(character)).length} 个英文字母组成`}>
            {characterMask(item.word)}
          </p>
        )}
      </div>

      <DictationSpellingField
        inputRef={inputRef}
        value={answer}
        onChange={onAnswerChange}
        error={error}
        readOnly={phase === 'feedback'}
        expected={item.word}
        underlineMistakes={preferences.underlineMistakes}
      />

      {phase === 'prompt' ? (
        <div className="dictation-actions">
          <Button variant="secondary" onClick={onSkip}>跳过</Button>
          <Button type="submit">提交</Button>
        </div>
      ) : (
        <div className={`dictation-feedback ${grade === 'correct' ? 'edge-success' : grade === 'skipped' ? 'edge-accent' : 'edge-danger'}`}>
          {grade === 'correct' ? (
            <p className="dictation-verdict dictation-verdict-correct">{currentStreak >= requiredStreak ? '拼写正确，该词已过关' : `拼写正确，连续 ${currentStreak} / ${requiredStreak}`}</p>
          ) : grade === 'skipped' ? (
            <>
              <p className="dictation-verdict dictation-verdict-skipped">已跳过本题</p>
              <p className="dictation-skip-note">本次不计错误，也不会中断连续正确；本题稍后会再次出现</p>
              <p className="dictation-correct">
                正确拼写 <span className="dictation-correct-word">{item.word}</span>
              </p>
            </>
          ) : (
            <>
              <p className="dictation-verdict">拼写不对</p>
              <p className="dictation-streak-reset">连续正确次数已归零</p>
              <p className="dictation-given">
                  你写了{' '}
                  <span className={`dictation-given-word${preferences.underlineMistakes ? ' show-mistakes' : ''}`}>
                    {preferences.underlineMistakes
                      ? spellingCharacters(answer, item.word).map(({ character, incorrect }, index) => (
                          <span className={incorrect ? 'incorrect-letter' : ''} key={`${character}-${index}`}>
                            {character}
                          </span>
                        ))
                      : answer}
                  </span>
                </p>
              <p className="dictation-correct">
                正确拼写 <span className="dictation-correct-word">{item.word}</span>
              </p>
            </>
          )}
          {(preferences.showPhonetic || preferences.showMeaning) && <div className="dictation-answer-details">
            {preferences.showPhonetic && item.phonetic && <p className="dictation-answer-phonetic">{item.phonetic}</p>}
            {preferences.showMeaning && <MeaningList
              meanings={preferredMeanings}
              showExamples={preferences.showExamples}
            />}
          </div>}
          <div className="dictation-actions">
            <Button type="submit">{isLast ? '看结果' : '下一题'}</Button>
          </div>
        </div>
      )}
    </form>
  )
}
