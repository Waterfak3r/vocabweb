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

// Hashing 50k ids costs ~13 ms per round start; word objects live as long as the loaded book, so
// remember each one's rank (an edited word is a new object and simply hashes again).
const rankCache = new WeakMap<object, number>();
function rankOf(item: { id: string }): number {
  let value = rankCache.get(item);
  if (value === undefined) {
    value = rank(item.id);
    rankCache.set(item, value);
  }
  return value;
}

function byRank(left: { rank: number; id: string }, right: { rank: number; id: string }): number {
  return left.rank - right.rank || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

const MIN_WORDS_FOR_AUTO = 20;
const ALPHABETICAL_SHARE = 0.85;
// One collator for every comparison: `localeCompare` with options builds a new one per call (~8 µs).
const COLLATOR = new Intl.Collator("en", { sensitivity: "base" });

function alphabeticalShare(count: number, wordAt: (index: number) => string): boolean {
  if (count < MIN_WORDS_FOR_AUTO) return false;
  let ascending = 0;
  for (let index = 1; index < count; index += 1) {
    if (COLLATOR.compare(wordAt(index - 1), wordAt(index)) <= 0) ascending += 1;
  }
  return ascending / (count - 1) >= ALPHABETICAL_SHARE;
}

/**
 * Whether a book is laid out A–Z (most exam lists: a, abandon, ability…). Studied in that order, a
 * group is a run of look-alike words starting with "a"; frequency- or unit-ordered books are not.
 */
export function isMostlyAlphabetical(words: readonly string[]): boolean {
  return alphabeticalShare(words.length, (index) => words[index]!);
}

type BookWord = { id: string; word: string };
/**
 * The A–Z check per in-memory word list. A list edited in place keeps its identity, so the cached
 * answer also records the length and both ends; any other drift only picks the other dealing order.
 */
const alphabeticalCache = new WeakMap<readonly BookWord[], { length: number; first: string; last: string; value: boolean }>();

function bookIsMostlyAlphabetical(words: readonly BookWord[]): boolean {
  const first = words[0]?.id ?? "";
  const last = words.at(-1)?.id ?? "";
  const cached = alphabeticalCache.get(words);
  if (cached && cached.length === words.length && cached.first === first && cached.last === last) return cached.value;
  const value = alphabeticalShare(words.length, (index) => words[index]!.word);
  alphabeticalCache.set(words, { length: words.length, first, last, value });
  return value;
}

/** Shuffle when asked, or by default (no setting) when the book itself is in A–Z order. */
export function shouldShuffleNewWords(order: NewWordOrder | undefined, bookWords: readonly BookWord[]): boolean {
  if (order === "shuffled") return true;
  if (order === "book") return false;
  return bookIsMostlyAlphabetical(bookWords);
}

/** Unstudied words in the order new words are dealt (input is in book order). */
export function orderNewWords<T extends { id: string }>(words: readonly T[], shuffle: boolean): T[] {
  if (!shuffle) return [...words];
  return words.map((item) => ({ item, id: item.id, rank: rankOf(item) })).sort(byRank).map((entry) => entry.item);
}

/**
 * The first `limit` words of `orderNewWords(candidates, shuffle)` without ordering the whole book:
 * one pass that keeps a small sorted window (a group is at most 100 words).
 */
export function pickNewWords<T extends { id: string }>(candidates: readonly T[], shuffle: boolean, limit: number): T[] {
  if (limit <= 0) return [];
  if (!shuffle) return candidates.slice(0, limit);
  const best: Array<{ item: T; id: string; rank: number }> = [];
  for (const item of candidates) {
    const itemRank = rankOf(item);
    // Most words lose to the current window's last entry: decide that without allocating.
    if (best.length === limit) {
      const last = best[limit - 1]!;
      if (itemRank > last.rank || (itemRank === last.rank && item.id >= last.id)) continue;
      best.pop();
    }
    const entry = { item, id: item.id, rank: itemRank };
    let index = best.length;
    while (index > 0 && byRank(entry, best[index - 1]!) < 0) index -= 1;
    best.splice(index, 0, entry);
  }
  return best.map((entry) => entry.item);
}
