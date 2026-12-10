import type { WordbookItem } from '../../domain/types'
import type { StudyDisplayPreferences } from '../../data/studyPreferences'
import type { EnglishAccent } from '../../data/pronunciationPreferences'
import { selectPreferredMeanings } from '../../domain/meaningSelection'
import { ExampleSentences } from './ExampleSentences'
import { MeaningList } from './MeaningList'
import { PronounceButton } from './PronounceButton'
import styles from './Flashcard.module.css'

export type FlashcardProps = {
  item: WordbookItem
  flipped: boolean
  onFlip: () => void
  onMastered?: () => void
  preferences?: StudyDisplayPreferences
  accent?: EnglishAccent
}

export function preferredMeanings(
  item: WordbookItem,
  preference: StudyDisplayPreferences['meaningPreference'],
) {
  return selectPreferredMeanings(item, preference)
}

/**
 * 3D flip card — the single choreographed motion of the app.
 * Front: the word alone, for recall. Back: the glosses.
 */
export function Flashcard({
  item,
  flipped,
  onFlip,
  onMastered,
  accent,
  preferences = {
    meaningPreference: 'zh',
    showExamples: true,
    showPhonetic: true,
    autoPlayAudio: true,
  },
}: FlashcardProps) {
  const meanings = preferredMeanings(item, preferences.meaningPreference)
  // A Chinese gloss has no examples of its own: borrow the dictionary's English ones.
  const borrowExamples = preferences.showExamples && !meanings.some((meaning) => meaning.example)
  return (
    <div className={styles.stage}>
      <button
        type="button"
        className={`${styles.card} ${flipped ? styles.flipped : ''}`}
        onClick={onFlip}
        aria-pressed={flipped}
        aria-label={flipped ? `${item.word}，已翻面，点击回到词头` : `${item.word}，点击翻面看释义`}
      >
        <span className={`${styles.face} ${styles.front}`} aria-hidden={flipped}>
          <span className={styles.faceLabel}>词头</span>
          <span className={styles.word}>{item.word}</span>
          {preferences.showPhonetic && item.phonetic && <span className={styles.phonetic}>{item.phonetic}</span>}
          <span className={styles.hint}>先想词义，再翻面</span>
        </span>

        <span className={`${styles.face} ${styles.back}`} aria-hidden={!flipped}>
          <span className={styles.faceLabel}>释义</span>
          <span className={styles.backWord}>{item.word}</span>
          <span className={styles.meanings}>
            <MeaningList meanings={meanings} showExamples={preferences.showExamples} />
            {borrowExamples && flipped && <ExampleSentences word={item.word} meanings={item.meanings} />}
          </span>
        </span>
      </button>

      {onMastered && (
        <button
          type="button"
          className={styles.mastered}
          aria-label={`将 ${item.word} 标熟为精通`}
          title="标熟为精通"
          onClick={onMastered}
        >
          熟
        </button>
      )}

      <div className={styles.cardActions}>
        <PronounceButton word={item.word} accent={accent} />
      </div>
    </div>
  )
}
