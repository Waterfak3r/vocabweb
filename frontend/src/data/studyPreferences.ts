import { safeLocalStorage, storageKey } from '../lib/storage'

export type MeaningPreference = 'zh' | 'en'
export type StudyModeKey = 'new' | 'review' | 'dictation'
export type StudyExerciseType = 'self-rating' | 'meaning-choice'

export type StudyDisplayPreferences = {
  meaningPreference: MeaningPreference
  showExamples: boolean
  showPhonetic: boolean
  autoPlayAudio: boolean
}

export type FlashcardDisplayPreferences = StudyDisplayPreferences & {
  exerciseTypes: StudyExerciseType[]
  /** Set once the learner picks exercises explicitly; otherwise the old two-exercise default reads as self-rating only. */
  exerciseTypesCustomized?: boolean
}

export type DictationStreak = 1 | 2 | 3

export type DictationDisplayPreferences = StudyDisplayPreferences & {
  underlineMistakes: boolean
  autoPlayAudio: boolean
  showMeaning: boolean
  showCharacterMask: boolean
  /** Consecutive correct spellings that finish a word in a dictation session. */
  requiredStreak?: DictationStreak
}

export type NewWordOrder = 'book' | 'shuffled'

export type WordbookStudyPreferences = {
  plan: {
    newWords: number
    dictation: number
    backlogReviews: number
    /** Words per flashcard group; defaults to 20. */
    groupSize?: number
    /** Dealing order of new words; absent = automatic (A–Z books shuffled, others in book order). */
    newWordOrder?: NewWordOrder
  }
  modes: {
    new: FlashcardDisplayPreferences
    review: FlashcardDisplayPreferences
    dictation: DictationDisplayPreferences
  }
}

const PREFERENCES_KEY = storageKey('study-preferences', 1)

export const DEFAULT_STUDY_PREFERENCES: WordbookStudyPreferences = {
  plan: {
    newWords: 20,
    dictation: 15,
    backlogReviews: 50,
  },
  modes: {
    new: {
      meaningPreference: 'zh',
      showExamples: true,
      showPhonetic: true,
      autoPlayAudio: true,
      exerciseTypes: ['self-rating'],
    },
    review: {
      meaningPreference: 'zh',
      showExamples: true,
      showPhonetic: true,
      autoPlayAudio: true,
      exerciseTypes: ['self-rating'],
    },
    dictation: {
      meaningPreference: 'zh',
      showExamples: true,
      showPhonetic: false,
      underlineMistakes: true,
      autoPlayAudio: true,
      showMeaning: false,
      showCharacterMask: true,
      requiredStreak: 2,
    },
  },
}

export const DEFAULT_GROUP_SIZE = 20
export const DEFAULT_DICTATION_STREAK: DictationStreak = 2

/** The pre-FSRS default asked both exercises; only an explicit choice keeps meaning-choice on. */
export function effectiveExerciseTypes(types: StudyExerciseType[], customized?: boolean): StudyExerciseType[] {
  const legacyDefault = types.length === 2 && types[0] === 'self-rating' && types[1] === 'meaning-choice'
  return legacyDefault && !customized ? ['self-rating'] : types
}

export function dictationStreakOf(preferences: Pick<DictationDisplayPreferences, 'requiredStreak'>): DictationStreak {
  return preferences.requiredStreak ?? DEFAULT_DICTATION_STREAK
}

type StoredPreferences = Record<string, WordbookStudyPreferences>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function boundedCount(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.min(999, Math.round(value)))
    : fallback
}

function displayPreferences(
  value: unknown,
  fallback: StudyDisplayPreferences,
): StudyDisplayPreferences {
  if (!isRecord(value)) return { ...fallback }
  return {
    meaningPreference: value.meaningPreference === 'en' || value.meaningPreference === 'zh'
      ? value.meaningPreference
      : fallback.meaningPreference,
    showExamples: typeof value.showExamples === 'boolean'
      ? value.showExamples
      : fallback.showExamples,
    showPhonetic: typeof value.showPhonetic === 'boolean'
      ? value.showPhonetic
      : fallback.showPhonetic,
    autoPlayAudio: typeof value.autoPlayAudio === 'boolean'
      ? value.autoPlayAudio
      : fallback.autoPlayAudio,
  }
}

const EXERCISE_TYPES: StudyExerciseType[] = ['self-rating', 'meaning-choice']

function flashcardPreferences(
  value: unknown,
  fallback: FlashcardDisplayPreferences,
): FlashcardDisplayPreferences {
  const display = displayPreferences(value, fallback)
  if (!isRecord(value) || !Array.isArray(value.exerciseTypes)) {
    return { ...display, exerciseTypes: [...fallback.exerciseTypes] }
  }
  const exerciseTypes = value.exerciseTypes.filter(
    (item): item is StudyExerciseType => item === 'self-rating' || item === 'meaning-choice',
  )
  const valid = exerciseTypes.length > 0
    && exerciseTypes.length <= EXERCISE_TYPES.length
    && exerciseTypes.length === value.exerciseTypes.length
    && new Set(exerciseTypes).size === exerciseTypes.length
  const customized = value.exerciseTypesCustomized === true
  return {
    ...display,
    exerciseTypes: valid ? effectiveExerciseTypes(exerciseTypes, customized) : [...fallback.exerciseTypes],
    ...(customized ? { exerciseTypesCustomized: true } : {}),
  }
}

export function normalizeStudyPreferences(value: unknown): WordbookStudyPreferences {
  if (!isRecord(value)) return structuredClone(DEFAULT_STUDY_PREFERENCES)
  const plan = isRecord(value.plan) ? value.plan : {}
  const modes = isRecord(value.modes) ? value.modes : {}
  const dictation = displayPreferences(modes.dictation, DEFAULT_STUDY_PREFERENCES.modes.dictation)
  return {
    plan: {
      newWords: boundedCount(plan.newWords, DEFAULT_STUDY_PREFERENCES.plan.newWords),
      dictation: boundedCount(plan.dictation, DEFAULT_STUDY_PREFERENCES.plan.dictation),
      backlogReviews: boundedCount(plan.backlogReviews, DEFAULT_STUDY_PREFERENCES.plan.backlogReviews),
      ...(typeof plan.groupSize === 'number' && Number.isInteger(plan.groupSize) && plan.groupSize >= 5 && plan.groupSize <= 100
        ? { groupSize: plan.groupSize }
        : {}),
      ...(plan.newWordOrder === 'book' || plan.newWordOrder === 'shuffled' ? { newWordOrder: plan.newWordOrder } : {}),
    },
    modes: {
      new: flashcardPreferences(modes.new, DEFAULT_STUDY_PREFERENCES.modes.new),
      review: flashcardPreferences(modes.review, DEFAULT_STUDY_PREFERENCES.modes.review),
      dictation: {
        ...dictation,
        underlineMistakes: isRecord(modes.dictation)
          && typeof modes.dictation.underlineMistakes === 'boolean'
          ? modes.dictation.underlineMistakes
          : DEFAULT_STUDY_PREFERENCES.modes.dictation.underlineMistakes,
        autoPlayAudio: isRecord(modes.dictation)
          && typeof modes.dictation.autoPlayAudio === 'boolean'
          ? modes.dictation.autoPlayAudio
          : DEFAULT_STUDY_PREFERENCES.modes.dictation.autoPlayAudio,
        showMeaning: isRecord(modes.dictation)
          && typeof modes.dictation.showMeaning === 'boolean'
          ? modes.dictation.showMeaning
          : DEFAULT_STUDY_PREFERENCES.modes.dictation.showMeaning,
        showCharacterMask: isRecord(modes.dictation)
          && typeof modes.dictation.showCharacterMask === 'boolean'
          ? modes.dictation.showCharacterMask
          : DEFAULT_STUDY_PREFERENCES.modes.dictation.showCharacterMask,
        requiredStreak: isRecord(modes.dictation)
          && (modes.dictation.requiredStreak === 1 || modes.dictation.requiredStreak === 2 || modes.dictation.requiredStreak === 3)
          ? modes.dictation.requiredStreak
          : DEFAULT_DICTATION_STREAK,
      },
    },
  }
}

function readAll(storage: Pick<Storage, 'getItem'>): StoredPreferences {
  try {
    const parsed = JSON.parse(storage.getItem(PREFERENCES_KEY) ?? '{}') as unknown
    if (!isRecord(parsed)) return {}
    return Object.fromEntries(
      Object.entries(parsed).map(([wordbookId, preferences]) => [
        wordbookId,
        normalizeStudyPreferences(preferences),
      ]),
    )
  } catch {
    return {}
  }
}

export function readStudyPreferences(
  wordbookId: string,
  storage?: Pick<Storage, 'getItem'>,
) {
  const target = storage ?? safeLocalStorage()
  if (!target) return structuredClone(DEFAULT_STUDY_PREFERENCES)
  return readAll(target)[wordbookId] ?? structuredClone(DEFAULT_STUDY_PREFERENCES)
}

export function writeStudyPreferences(
  wordbookId: string,
  preferences: WordbookStudyPreferences,
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
) {
  const target = storage ?? safeLocalStorage()
  if (!target) return
  try {
    const all = readAll(target)
    all[wordbookId] = normalizeStudyPreferences(preferences)
    target.setItem(PREFERENCES_KEY, JSON.stringify(all))
  } catch (error) {
    // Storage may be unavailable in privacy mode; the in-memory UI still works.
    console.warn('学习偏好未能保存到本地存储', error)
  }
}
