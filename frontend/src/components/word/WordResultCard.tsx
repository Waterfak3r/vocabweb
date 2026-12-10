import { useEffect, useMemo, useState } from 'react'
import type { WordEntry } from '../../domain/types'
import { AddToWordbookButton } from './AddToWordbookButton'
import { ExampleSentences } from './ExampleSentences'
import { MeaningList } from './MeaningList'
import { ZhMeaningText } from './ZhMeaningText'
import { PronounceButton } from './PronounceButton'
import { WordHeadword } from './WordHeadword'
import styles from './WordResultCard.module.css'

export type WordResultCardProps = {
  entry: WordEntry
  /** Show the add-to-wordbook action (false on wordbook rows) */
  showAddAction?: boolean
}

/** A full dictionary entry, set like a page from a pocket dictionary. */
export function WordResultCard({ entry, showAddAction = true }: WordResultCardProps) {
  const available = useMemo(() => entry.availableLanguages ?? [
    ...(entry.zhMeaning ? ['zh' as const] : []),
    ...(entry.meanings.length ? ['en' as const] : []),
  ], [entry.availableLanguages, entry.meanings.length, entry.zhMeaning])
  const [language, setLanguage] = useState<'zh' | 'en'>(() => {
    try {
      const stored = localStorage.getItem('vocab-dictionary-language-v1')
      if (stored === 'en' || stored === 'zh') return stored
    } catch { /* Storage is optional. */ }
    return 'zh'
  })
  const activeLanguage = available.includes(language) ? language : available[0] ?? 'en'

  useEffect(() => {
    if (activeLanguage !== language) setLanguage(activeLanguage)
  }, [activeLanguage, language])

  function chooseLanguage(next: 'zh' | 'en') {
    if (!available.includes(next)) return
    setLanguage(next)
    try { localStorage.setItem('vocab-dictionary-language-v1', next) } catch { /* Storage is optional. */ }
  }
  const englishSource = entry.sources?.some((source) => source.id === 'open_english_wordnet')
    ? 'OEWN 2025'
    : entry.sources?.some((source) => source.id === 'wiktionary')
      ? 'Wiktionary'
      : '在线补充'

  return (
    <article className={`${styles.card} home-word-card`}>
      <header className={styles.header}>
        <WordHeadword word={entry.word} phonetic={entry.phonetic} source={entry.source} />
        <div className={styles.headerActions}>
          {showAddAction && <AddToWordbookButton entry={entry} />}
          <PronounceButton word={entry.word} />
        </div>
      </header>

      <hr className={styles.rule} />

      <div className="dictionary-language-row">
        <div className="dictionary-language-switch" role="group" aria-label="释义语言">
          <button type="button" className={activeLanguage === 'zh' ? 'active' : ''} disabled={!available.includes('zh')} onClick={() => chooseLanguage('zh')}>中文释义</button>
          <button type="button" className={activeLanguage === 'en' ? 'active' : ''} disabled={!available.includes('en')} onClick={() => chooseLanguage('en')}>English</button>
        </div>
        {entry.sources?.length ? <span className="dictionary-source-note">{activeLanguage === 'zh' ? 'ECDICT' : englishSource}</span> : null}
      </div>
      {activeLanguage === 'zh' && entry.zhMeaning ? (
        <div className="chinese-meaning-list">
          <ZhMeaningText text={entry.zhMeaning} />
          <ExampleSentences word={entry.word} meanings={entry.meanings} />
        </div>
      ) : (
        <MeaningList meanings={entry.meanings} />
      )}

    </article>
  )
}
