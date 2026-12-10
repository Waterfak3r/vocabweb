import type { WordMeaning } from './types'

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The word and its common English inflections (abandon → abandons, abandoned, abandoning…). */
export function wordVariants(word: string): string[] {
  const trimmed = word.trim()
  if (!trimmed) return []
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
  return [...variants]
}

/** Whole-word, case-insensitive matcher for the word and its inflections (global). */
export function wordPattern(word: string): RegExp | null {
  const variants = wordVariants(word)
  if (!variants.length) return null
  const ordered = variants.sort((a, b) => b.length - a.length).map(escapeRegExp)
  return new RegExp(`(?<![A-Za-z])(?:${ordered.join('|')})(?![A-Za-z])`, 'gi')
}

export type ExampleSegment = { text: string; match: boolean }

/** An example split so the target word can be set in bold. */
export function highlightWord(example: string, word: string): ExampleSegment[] {
  const pattern = wordPattern(word)
  if (!pattern) return [{ text: example, match: false }]
  const segments: ExampleSegment[] = []
  let last = 0
  for (const found of example.matchAll(pattern)) {
    const index = found.index ?? 0
    if (index > last) segments.push({ text: example.slice(last, index), match: false })
    segments.push({ text: found[0], match: true })
    last = index + found[0].length
  }
  if (last < example.length) segments.push({ text: example.slice(last), match: false })
  return segments
}

const MIN_LENGTH = 12
const MAX_LENGTH = 160

/**
 * Example sentences worth showing next to a Chinese gloss: the dictionary's English examples that
 * actually use the word (an example for another sense, or one that only names a synonym, reads as
 * noise), de-duplicated, in dictionary order, at most `limit`.
 */
export function pickExamples(item: { word: string; meanings: readonly WordMeaning[] }, limit = 2): string[] {
  const pattern = wordPattern(item.word)
  if (!pattern || limit <= 0) return []
  const seen = new Set<string>()
  const picked: string[] = []
  for (const meaning of item.meanings) {
    const example = meaning.example?.replace(/\s+/g, ' ').trim()
    if (!example || example.length < MIN_LENGTH || example.length > MAX_LENGTH) continue
    const key = example.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    pattern.lastIndex = 0
    if (!pattern.test(example)) continue
    picked.push(example)
    if (picked.length >= limit) break
  }
  return picked
}
