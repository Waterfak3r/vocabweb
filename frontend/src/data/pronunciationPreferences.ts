import { safeLocalStorage, storageKey } from '../lib/storage'

export type EnglishAccent = 'gb' | 'us'

export type PronunciationPreferences = {
  accent: EnglishAccent
}

export const DEFAULT_PRONUNCIATION_PREFERENCES: PronunciationPreferences = {
  accent: 'gb',
}

const KEY = storageKey('pronunciation-preferences', 1)

export function normalizePronunciationPreferences(value: unknown): PronunciationPreferences {
  if (!value || typeof value !== 'object') return { ...DEFAULT_PRONUNCIATION_PREFERENCES }
  return (value as { accent?: unknown }).accent === 'us' ? { accent: 'us' } : { accent: 'gb' }
}

export function readPronunciationPreferences(
  storage?: Pick<Storage, 'getItem'>,
): PronunciationPreferences {
  const target = storage ?? safeLocalStorage()
  if (!target) return { ...DEFAULT_PRONUNCIATION_PREFERENCES }
  try {
    return normalizePronunciationPreferences(JSON.parse(target.getItem(KEY) ?? 'null'))
  } catch {
    return { ...DEFAULT_PRONUNCIATION_PREFERENCES }
  }
}

export function writePronunciationPreferences(
  value: PronunciationPreferences,
  storage?: Pick<Storage, 'setItem'>,
): PronunciationPreferences {
  const normalized = normalizePronunciationPreferences(value)
  const target = storage ?? safeLocalStorage()
  if (!target) return normalized
  try {
    target.setItem(KEY, JSON.stringify(normalized))
  } catch {
    // The active setting remains usable when storage is unavailable.
  }
  return normalized
}
