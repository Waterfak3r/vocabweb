import { fsrs, get_fuzz_range } from "ts-fsrs";
import { learningDayOf, learningDayStart } from "./learning-day.js";
import { DEFAULT_REVIEW_SCHEDULE, replayLadder, type WordLadderState } from "./ladder.js";
export { DEFAULT_TIME_ZONE, isValidTimeZone, learningDayKey, learningDayKeyOf, learningDayOf, learningDayStart, resolveTimeZone } from "./learning-day.js";
import type {
  FsrsRetainedState, LearningEvent, StudyReviewPreview, LearningVerdict, LevelCounts, MyWordbook, ReviewSchedule, WordbookProgress, WordLevel,
} from "./types.js";

/**
 * FSRS scheduling on top of the immutable learning-event log.
 *
 * - A learning day starts at 04:00 in the learner's time zone, so everything due "today" is ready
 *   in the morning and late-night study still counts toward the previous day.
 * - Only the first rating of a word in one learning day updates its memory state. Repeated misses
 *   inside one round therefore record exactly one lapse.
 * - Words answered before the FSRS cutover keep their legacy due day, so switching algorithms never
 *   floods the review queue. Their stability/difficulty are still replayed from the full history.
 */

export const FSRS_REQUEST_RETENTION = 0.9;
export const FSRS_MAXIMUM_INTERVAL = 365;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const algorithm = fsrs({
  request_retention: FSRS_REQUEST_RETENTION,
  maximum_interval: FSRS_MAXIMUM_INTERVAL,
  enable_fuzz: false,
  enable_short_term: false,
});

export type FsrsGrade = 1 | 2 | 3 | 4;
export interface FsrsMemory { stability: number; difficulty: number; }

export interface FsrsContext {
  /** IANA zone used to split learning days. Invalid or missing values fall back to Asia/Shanghai. */
  timeZone: string;
  /** Epoch ms of the deployment that switched this database to FSRS; absent for FSRS-native data. */
  cutoverAt?: number;
  /** Legacy wordbook ladder, used only to preserve pre-cutover due days. */
  legacySchedule?: ReviewSchedule;
}

/**
 * A replayed FSRS word state. It deliberately extends the legacy ladder shape so every existing
 * view (`StudiedWord`, queue items, filters) keeps its field meanings; FSRS-only data is additive.
 */
export interface WordStudyState extends WordLadderState {
  stability?: number;
  difficulty?: number;
  reps: number;
  lapses: number;
  /** Marked as known: excluded from automatic review until restored in word management. */
  suspended: boolean;
  lastReviewDay?: number;
  dueDay?: number;
  firstLearnedDay?: number;
  /** A not-yet-learned word missed earlier in this learning day; the later pass is graded by it. */
  pendingNew?: { day: number; grade: FsrsGrade };
}

// --- FSRS core ---

export function gradeOfVerdict(verdict: LearningVerdict | undefined): FsrsGrade {
  return verdict === "unknown" ? 1 : verdict === "vague" ? 2 : 3;
}

const LEGACY_MARK_STABILITY_BAND: Record<1 | 2 | 3, readonly [number, number]> = { 1: [0.5, 2.9], 2: [3, 13.9], 3: [14, 44.9] };

export function levelFromStability(stability: number): WordLevel {
  return stability < 3 ? 1 : stability < 14 ? 2 : stability < 45 ? 3 : 4;
}

function stableHash(value: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}

function fuzzed(interval: number, elapsedDays: number, seed: string): number {
  if (interval < 3) return interval;
  const { min_ivl: min, max_ivl: max } = get_fuzz_range(interval, elapsedDays, FSRS_MAXIMUM_INTERVAL);
  const fraction = stableHash(seed) / 4_294_967_296;
  return Math.min(FSRS_MAXIMUM_INTERVAL, Math.max(1, Math.floor(fraction * (max - min + 1) + min)));
}

/** Memory states and whole-day intervals for all four grades, with the ts-fsrs ordering rules. */
function nextOptions(memory: FsrsMemory | null, elapsedDays: number, seed: string): Record<FsrsGrade, { memory: FsrsMemory; interval: number }> {
  const retrievability = memory ? algorithm.forgetting_curve(elapsedDays, memory.stability) : undefined;
  const states = ([1, 2, 3, 4] as const).map((grade) => {
    const next = algorithm.next_state(memory, memory ? elapsedDays : 0, grade, retrievability);
    return { stability: next.stability, difficulty: next.difficulty };
  });
  const raw = states.map((state, index) => fuzzed(algorithm.next_interval(state.stability, elapsedDays), elapsedDays, `${seed}:${index}`));
  let again = raw[0]!; let hard = raw[1]!; let good = raw[2]!; let easy = raw[3]!;
  again = Math.min(again, hard);
  hard = Math.max(hard, again + 1);
  good = Math.max(good, hard + 1);
  easy = Math.max(easy, good + 1);
  const cap = (value: number) => Math.max(1, Math.min(FSRS_MAXIMUM_INTERVAL, value));
  return {
    1: { memory: states[0]!, interval: cap(again) },
    2: { memory: states[1]!, interval: cap(hard) },
    3: { memory: states[2]!, interval: cap(good) },
    4: { memory: states[3]!, interval: cap(easy) },
  };
}

/** Legacy ease 1.3–2.8 maps onto FSRS difficulty 10–4 (the audit's agreed conversion). */
export function difficultyFromEase(ease: number): number {
  if (!Number.isFinite(ease)) ease = 2.5;
  return Math.min(10, Math.max(1, 10 - (ease - 1.3) * 4));
}

const LEGACY_MARK_STABILITY: Record<1 | 2 | 3, keyof ReviewSchedule> = { 1: "learningDays", 2: "familiarDays", 3: "masteredDays" };

type MutableState = {
  memory: FsrsMemory | null;
  reps: number;
  lapses: number;
  suspended: boolean;
  lastReviewDay?: number;
  dueDay?: number;
  scheduledDays: number;
  relearning: boolean;
  firstLearnedDay?: number;
  pendingNew?: { day: number; grade: FsrsGrade };
};

function seedOf(event: Pick<LearningEvent, "wordbookId" | "wordId">, reps: number): string {
  return `${event.wordbookId}\u0000${event.wordId}\u0000${reps}`;
}

function rate(state: MutableState, day: number, grade: FsrsGrade, seed: string): void {
  if (state.memory && state.lastReviewDay === day) return; // one memory update per learning day
  const elapsed = state.memory && state.lastReviewDay !== undefined ? Math.max(0, day - state.lastReviewDay) : 0;
  const option = nextOptions(state.memory, elapsed, seed)[grade];
  if (state.memory && grade === 1) state.lapses += 1;
  if (!state.memory) state.firstLearnedDay = day;
  state.memory = option.memory;
  state.reps += 1;
  state.lastReviewDay = day;
  state.dueDay = day + option.interval;
  state.scheduledDays = option.interval;
  state.relearning = grade === 1;
  state.pendingNew = undefined;
}

function restoreRetained(state: MutableState, event: Extract<LearningEvent, { kind: "mark" }>, context: FsrsContext): void {
  const retained = event.retainedState!;
  const snapshot = retained.fsrs;
  const tz = context.timeZone;
  // Stored baselines may be damaged; unreadable instants and numbers fall back instead of throwing.
  const dayOf = (iso: string | undefined) => {
    const ms = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(ms) ? learningDayOf(ms, tz) : undefined;
  };
  const count = (value: number | undefined) => (Number.isFinite(value) && value! >= 0 ? value! : 0);
  if (snapshot) {
    const validMemory = Number.isFinite(snapshot.stability) && snapshot.stability! > 0
      && Number.isFinite(snapshot.difficulty) && snapshot.difficulty! >= 1 && snapshot.difficulty! <= 10;
    state.memory = validMemory ? { stability: snapshot.stability!, difficulty: snapshot.difficulty! } : null;
    state.reps = count(snapshot.reps);
    state.lapses = count(snapshot.lapses);
    state.suspended = snapshot.suspended === true;
    state.lastReviewDay = dayOf(snapshot.lastReviewAt);
    state.dueDay = dayOf(snapshot.dueAt);
    state.scheduledDays = count(snapshot.scheduledDays);
    state.relearning = snapshot.relearning === true;
    state.firstLearnedDay = dayOf(snapshot.firstLearnedAt);
    const pendingDay = dayOf(snapshot.pendingNew?.at);
    state.pendingNew = snapshot.pendingNew && pendingDay !== undefined
      ? { day: pendingDay, grade: snapshot.pendingNew.grade }
      : undefined;
    return;
  }
  // A baseline compacted by the ladder-only release: derive memory from its adaptive interval.
  const day = learningDayOf(Date.parse(event.occurredAt), tz);
  state.suspended = false;
  state.pendingNew = undefined;
  if (event.level === 0) {
    state.memory = null;
    state.reps = 0;
    state.lapses = 0;
    state.lastReviewDay = undefined;
    state.dueDay = undefined;
    state.scheduledDays = 0;
    state.relearning = false;
    return;
  }
  const interval = Number.isFinite(retained.reviewIntervalDays) ? Math.max(1, retained.reviewIntervalDays) : 1;
  state.memory = { stability: interval, difficulty: difficultyFromEase(retained.easeFactor) };
  state.reps = Math.max(state.reps, event.level);
  state.lastReviewDay = day;
  state.dueDay = dayOf(retained.nextReviewAt) ?? day + interval;
  state.scheduledDays = Math.max(1, state.dueDay - day);
  state.relearning = retained.relearning;
  state.firstLearnedDay ??= day;
}

/** Keep the legacy due day for words that were last scheduled by the ladder release. */
function anchorToLegacy(state: MutableState, before: LearningEvent[], context: FsrsContext): void {
  if (!before.length || !state.memory || state.suspended) return;
  const ladder = replayLadder(before, undefined, context.legacySchedule ?? DEFAULT_REVIEW_SCHEDULE);
  if (ladder.level === 0 || !ladder.nextReviewAt) return;
  const due = Date.parse(ladder.nextReviewAt);
  if (!Number.isFinite(due)) return;
  state.dueDay = learningDayOf(due, context.timeZone);
  if (state.lastReviewDay !== undefined) state.scheduledDays = Math.max(1, state.dueDay - state.lastReviewDay);
}

function levelOf(state: MutableState): WordLevel {
  if (state.suspended) return 4;
  if (!state.memory) return 0;
  return levelFromStability(state.memory.stability);
}

/**
 * Replay one word's ordered history into its FSRS state. `onEvent` receives the displayed level
 * right after each event (recent-activity "result" column).
 */
export function replayFsrs(
  events: LearningEvent[],
  context: FsrsContext,
  onEvent?: (event: LearningEvent, level: WordLevel) => void,
): WordStudyState {
  const tz = context.timeZone;
  const state: MutableState = { memory: null, reps: 0, lapses: 0, suspended: false, scheduledDays: 0, relearning: false };
  let level: WordLevel = 0;
  let levelReachedAt: string | undefined;
  const cutover = context.cutoverAt;
  let anchored = cutover === undefined;
  const legacyHistory: LearningEvent[] = [];
  for (const event of events) {
    const at = Date.parse(event.occurredAt);
    if (!anchored && Number.isFinite(at) && at >= cutover!) {
      anchorToLegacy(state, legacyHistory, context);
      anchored = true;
    }
    if (!anchored) legacyHistory.push(event);
    const day = learningDayOf(Number.isFinite(at) ? at : 0, tz);
    const seed = seedOf(event, state.reps);
    const previous: WordLevel = level;
    switch (event.kind) {
      case "new": {
        const grade = gradeOfVerdict(event.verdict);
        if (grade < 3) state.suspended = false;
        if (state.memory) {
          rate(state, day, grade, seed);
        } else if (grade === 3) {
          const firstGrade = state.pendingNew?.day === day ? state.pendingNew.grade : grade;
          rate(state, day, firstGrade, seed);
        } else if (state.pendingNew?.day !== day) {
          state.pendingNew = { day, grade };
        }
        break;
      }
      case "flashcard": {
        const grade = gradeOfVerdict(event.verdict);
        // A miss after 标熟 means the word is not mastered after all. The ladder release kept marked
        // words in long-term review and demoted them on such a miss; keep that word in review too.
        if (grade < 3) state.suspended = false;
        const firstGrade = !state.memory && state.pendingNew?.day === day ? state.pendingNew.grade : grade;
        rate(state, day, firstGrade, seed);
        break;
      }
      case "dictation":
        // Spelling is optional practice: a correct answer is a successful recall of a learned word,
        // a misspelling is not treated as forgetting the meaning.
        if (event.correct && state.memory) rate(state, day, 3, seed);
        break;
      case "mark":
        if (event.retainedState) {
          restoreRetained(state, event, context);
        } else if (event.restore) {
          state.suspended = false;
          if (state.memory && (state.dueDay === undefined || state.dueDay < day)) {
            state.dueDay = day;
            if (state.lastReviewDay !== undefined) state.scheduledDays = Math.max(1, day - state.lastReviewDay);
          }
        } else if (event.level === 0) {
          state.memory = null;
          state.reps = 0;
          state.lapses = 0;
          state.suspended = false;
          state.lastReviewDay = undefined;
          state.dueDay = undefined;
          state.scheduledDays = 0;
          state.relearning = false;
          state.pendingNew = undefined;
          state.firstLearnedDay = undefined;
        } else if (event.level === 4) {
          state.suspended = true;
          state.pendingNew = undefined;
        } else {
          // Legacy manual rungs: seed memory with that rung's old checkpoint length.
          const interval = Math.max(1, (context.legacySchedule ?? DEFAULT_REVIEW_SCHEDULE)[LEGACY_MARK_STABILITY[event.level]]);
          // Stability stays inside the band of the rung the user picked, so the shown level matches.
          const [low, high] = LEGACY_MARK_STABILITY_BAND[event.level];
          state.memory = { stability: Math.min(high, Math.max(low, interval)), difficulty: state.memory?.difficulty ?? 5 };
          state.suspended = false;
          state.reps += 1;
          state.lastReviewDay = day;
          state.dueDay = day + interval;
          state.scheduledDays = interval;
          state.relearning = false;
          state.pendingNew = undefined;
        }
        break;
    }
    level = levelOf(state);
    if (event.kind === "mark" && event.retainedState) {
      levelReachedAt = event.retainedState.fsrs?.levelReachedAt ?? event.retainedState.levelReachedAt ?? levelReachedAt;
    } else if (level !== previous || event.kind === "mark") {
      levelReachedAt = event.occurredAt;
    }
    onEvent?.(event, level);
  }
  if (!anchored) anchorToLegacy(state, legacyHistory, context);
  const lastStudiedAt = events.length ? events[events.length - 1]!.occurredAt : undefined;
  const scheduled = state.memory && !state.suspended && state.dueDay !== undefined;
  return {
    level,
    recognitionStreak: 0,
    reviewIntervalDays: state.memory ? state.scheduledDays : 0,
    easeFactor: 2.3,
    relearning: state.relearning,
    reps: state.reps,
    lapses: state.lapses,
    suspended: state.suspended,
    ...(state.memory ? { stability: state.memory.stability, difficulty: state.memory.difficulty } : {}),
    ...(state.lastReviewDay !== undefined ? { lastReviewDay: state.lastReviewDay } : {}),
    ...(state.dueDay !== undefined ? { dueDay: state.dueDay } : {}),
    ...(state.firstLearnedDay !== undefined ? { firstLearnedDay: state.firstLearnedDay } : {}),
    ...(state.pendingNew ? { pendingNew: state.pendingNew } : {}),
    ...(levelReachedAt !== undefined ? { levelReachedAt } : {}),
    ...(lastStudiedAt !== undefined ? { lastStudiedAt } : {}),
    ...(scheduled ? { nextReviewAt: new Date(learningDayStart(state.dueDay!, tz)).toISOString() } : {}),
  };
}

/** Serializable FSRS part of a compacted baseline; days are stored as instants so the zone can change. */
export function retainedFsrsState(state: WordStudyState, timeZone: string): FsrsRetainedState {
  const at = (day: number | undefined) => day === undefined ? undefined : new Date(learningDayStart(day, timeZone) + HOUR_MS).toISOString();
  const lastReviewAt = at(state.lastReviewDay);
  const dueAt = at(state.dueDay);
  const firstLearnedAt = at(state.firstLearnedDay);
  return {
    ...(state.stability !== undefined && state.difficulty !== undefined ? { stability: state.stability, difficulty: state.difficulty } : {}),
    reps: state.reps,
    lapses: state.lapses,
    suspended: state.suspended,
    scheduledDays: state.reviewIntervalDays,
    relearning: state.relearning,
    ...(lastReviewAt ? { lastReviewAt } : {}),
    ...(dueAt ? { dueAt } : {}),
    ...(firstLearnedAt ? { firstLearnedAt } : {}),
    ...(state.levelReachedAt ? { levelReachedAt: state.levelReachedAt } : {}),
    ...(state.pendingNew ? { pendingNew: { at: at(state.pendingNew.day)!, grade: state.pendingNew.grade } } : {}),
  };
}

export function emptyStudyState(): WordStudyState {
  return { level: 0, recognitionStreak: 0, reviewIntervalDays: 0, easeFactor: 2.3, relearning: false, reps: 0, lapses: 0, suspended: false };
}

function bucketByWord(events: LearningEvent[]): Map<string, LearningEvent[]> {
  const buckets = new Map<string, LearningEvent[]>();
  for (const event of events) {
    const bucket = buckets.get(event.wordId);
    if (bucket) bucket.push(event); else buckets.set(event.wordId, [event]);
  }
  for (const bucket of buckets.values()) bucket.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
  return buckets;
}

export interface StudyReplayResult {
  states: Map<string, WordStudyState>;
  eventLevels: Map<string, WordLevel>;
}

/** Replay one wordbook's history (all words) once. */
export function studyReplay(events: LearningEvent[], context: FsrsContext): StudyReplayResult {
  const states = new Map<string, WordStudyState>();
  const eventLevels = new Map<string, WordLevel>();
  for (const [wordId, bucket] of bucketByWord(events)) {
    states.set(wordId, replayFsrs(bucket, context, (event, level) => eventLevels.set(event.id, level)));
  }
  return { states, eventLevels };
}

export function studyStates(events: LearningEvent[], context: FsrsContext): Map<string, WordStudyState> {
  const states = new Map<string, WordStudyState>();
  for (const [wordId, bucket] of bucketByWord(events)) states.set(wordId, replayFsrs(bucket, context));
  return states;
}

export function studyStateOf(states: Map<string, WordStudyState>, wordId: string): WordStudyState {
  return states.get(wordId) ?? emptyStudyState();
}

/** Due when learned, not marked as known, and its due learning day has started. */
export function isReviewDue(state: Pick<WordStudyState, "level" | "nextReviewAt" | "suspended">, now: Date): boolean {
  if (state.level === 0 || state.suspended || !state.nextReviewAt) return false;
  const due = Date.parse(state.nextReviewAt);
  return !Number.isFinite(due) || now.getTime() >= due;
}

export type StudyReviewLane = "protected" | "regular" | "backlog";

/** Short or relearning intervals are protected; long-ignored debt becomes capped backlog. */
export function studyReviewLane(
  state: Pick<WordStudyState, "level" | "nextReviewAt" | "suspended" | "reviewIntervalDays" | "relearning">,
  now: Date,
): StudyReviewLane | null {
  if (!isReviewDue(state, now)) return null;
  const due = Date.parse(state.nextReviewAt!);
  const overdueDays = Number.isFinite(due) ? Math.max(0, Math.floor((now.getTime() - due) / DAY_MS)) : Number.POSITIVE_INFINITY;
  const interval = Math.max(1, state.reviewIntervalDays);
  if (overdueDays > Math.max(7, interval * 2)) return "backlog";
  if (state.relearning || interval <= 3) return "protected";
  return "regular";
}

export function progressFromLevels(levels: LevelCounts, total: number): WordbookProgress {
  const percent = total ? Math.round(((levels.l1 * 0.25 + levels.l2 * 0.5 + levels.l3 * 0.75 + levels.l4) / total) * 100) : 0;
  return { mastered: levels.l3 + levels.l4, learning: levels.l1, review: levels.l2, unstudied: levels.l0, percent, levels };
}

export function progressOfStates(book: Pick<MyWordbook, "words">, states: Map<string, WordStudyState>): WordbookProgress {
  const levels: LevelCounts = { l0: 0, l1: 0, l2: 0, l3: 0, l4: 0 };
  for (const word of book.words) levels[`l${studyStateOf(states, word.id).level}` as keyof LevelCounts] += 1;
  return progressFromLevels(levels, book.words.length);
}

export function dueCountOfStates(book: Pick<MyWordbook, "words">, states: Map<string, WordStudyState>, now: Date): number {
  let count = 0;
  for (const word of book.words) if (isReviewDue(studyStateOf(states, word.id), now)) count += 1;
  return count;
}

export type ReviewPreview = StudyReviewPreview;

/** What each self-rating button would schedule, using the same rules as replay. */
export function previewReview(
  state: WordStudyState,
  word: { wordbookId: string; wordId: string },
  now: Date,
  timeZone: string,
): ReviewPreview {
  const day = learningDayOf(now.getTime(), timeZone);
  const memory = state.stability !== undefined && state.difficulty !== undefined && !state.suspended
    ? { stability: state.stability, difficulty: state.difficulty }
    : null;
  if (memory && state.lastReviewDay === day) {
    const due = state.nextReviewAt;
    return { alreadyRatedToday: true, ...(due ? { unknown: due, vague: due, know: due } : {}) };
  }
  const elapsed = memory && state.lastReviewDay !== undefined ? Math.max(0, day - state.lastReviewDay) : 0;
  const options = nextOptions(memory, elapsed, seedOf(word, state.reps));
  const at = (grade: FsrsGrade) => new Date(learningDayStart(day + options[grade].interval, timeZone)).toISOString();
  const pending = !memory && state.pendingNew?.day === day ? state.pendingNew.grade : undefined;
  // A new word's first non-know answer today fixes the grade it enters memory with (see replayFsrs),
  // so every button leads to that same date.
  return {
    alreadyRatedToday: false,
    unknown: at(pending ?? 1),
    vague: at(pending ?? 2),
    know: at(pending ?? 3),
  };
}
