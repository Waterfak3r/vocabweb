import type { NewWordOrder } from "./types.js";

/** FNV-1a: a stable pseudo-random rank, so a shuffled book deals the same order on every device. */
function rank(id: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < id.length; index += 1) {
    result ^= id.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}

const MIN_WORDS_FOR_AUTO = 20;
const ALPHABETICAL_SHARE = 0.85;

/**
 * Whether a book is laid out A–Z (most exam lists: a, abandon, ability…). Studied in that order, a
 * group is a run of look-alike words starting with "a"; frequency- or unit-ordered books are not.
 */
export function isMostlyAlphabetical(words: readonly string[]): boolean {
  if (words.length < MIN_WORDS_FOR_AUTO) return false;
  let ascending = 0;
  for (let index = 1; index < words.length; index += 1) {
    if (words[index - 1]!.localeCompare(words[index]!, "en", { sensitivity: "base" }) <= 0) ascending += 1;
  }
  return ascending / (words.length - 1) >= ALPHABETICAL_SHARE;
}

/** Shuffle when asked, or by default (no setting) when the book itself is in A–Z order. */
export function shouldShuffleNewWords(order: NewWordOrder | undefined, bookWordsInOrder: () => readonly string[]): boolean {
  if (order === "shuffled") return true;
  if (order === "book") return false;
  return isMostlyAlphabetical(bookWordsInOrder());
}

/** Unstudied words in the order new words are dealt (input is in book order). */
export function orderNewWords<T extends { id: string }>(words: readonly T[], shuffle: boolean): T[] {
  if (!shuffle) return [...words];
  return [...words].sort((left, right) => rank(left.id) - rank(right.id) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}
