import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createAccountAvatar, publicAvatarUrl } from "../account-avatar.js";
import { isValidWordQuery, normalizeWord } from "../words/normalize.js";
import { isJsonObject } from "./validation.js";
import {
  applyCatalogChanges,
  catalogAtRevision,
  catalogDiffStats,
  diffCatalogWords,
  inverseRevisionAgainstHead,
  meaningfulCatalogChanges,
  sameCatalogWord,
  threeWayContribution,
  validateContributionMerge,
} from "./collaboration.js";
import {
  BATCH_SIZE, DEFAULT_WORDBOOK_STUDY_PREFERENCES, RETENTION_MS, card, catalogCard as buildCatalogCard, clone, compactLearningEvents, defaultClient,
  EMPTY, eventsByWordbook, migrate, queueItem, reviewScheduleOf,
  sameMeanings, shortActivityMeaning, studiedWord, toCatalogWords, toWordbookWords, visibleTo,
} from "./ladder.js";
import { entryIdOf } from "./entry-id.js";
import {
  dueCountOfStates, isReviewDue, learningDayKey, levelFromStability, learningDayOf, previewReview, progressOfStates, replayFsrs, resolveTimeZone,
  retainedFsrsState, studyReplay, studyReviewLane, studyStateOf, studyStates,
  type FsrsContext, type StudyReviewLane, type WordStudyState,
} from "./fsrs.js";
import { pickNewWords, shouldShuffleNewWords } from "./new-word-order.js";
import type { ClientData, State } from "./ladder.js";
import type {
  AccountAvatar, AccountAvatarInput, AccountStudyProfile, AccountUser, BatchWordInput, BatchWordResult, CatalogAuthor, CatalogCard, CatalogConflict, CatalogContribution, CatalogContributionView,
  CatalogQuery, CatalogRevision, CatalogRevisionSummary, CatalogRevisionView, CatalogWordChange, CatalogWordbook, CatalogWordsPage, CatalogWordsQuery,
  CatalogUpdateMutationResult, CommitImportDraftInput, ContributionMutationResult, ContributionPreview, CreateCatalogContributionInput, CreateImportDraftInput, CreateMyWordbookInput,
  CursorPage, CursorQuery,
  ImportDraft, ImportDraftEntry, ImportDraftTaskSummary, LearningEvent, LearningEventInput, LearningQueueItem, LevelCounts, MyWordbook, MyWordbookCard, MyWordbookWordsPage, MyWordbookWordsQuery,
  MeaningPreference, ResolveCatalogContributionInput, ResolvedImportDraftEntry, RevertPreview, RevertRevisionInput, ReviewSchedule, RevisionMutationResult,
  StartStudyRoundInput, StudyChoiceOption, StudyDashboard, StudyRound, StudyRoundAnswerInput, StudyRoundMutationResult, StudyReviewPreview, StudyRoundSyncOperation, StudyRoundSyncResult, StudyRoundView,
  StudyRoundTask, StudyRoundTaskOptions, StudyRoundUndoEntry, StudyStore, StudyWordEntry, SyncedStudySettings, UpdateCatalogWordbookInput, UpdateMyWordbookInput,
  UpdateStudySettingsInput, UpdateWordInput, UpdateWordResult, UploadCatalogWordbookInput, WordbookStudyPreferences, WordbookWord,
  WordLearningStatus, WordLevel,
} from "./types.js";

export { EMPTY, migrate };
export type { ClientData, State };

export type StudyResourceLimits = {
  maxWordbooksPerClient: number;
  maxWordsPerClient: number;
  maxDraftsPerClient: number;
};

export type StudyRoundSelectionContext = {
  clientId: string;
  wordbookId: string;
  mode: StudyRound["mode"];
  scope: StudyRound["scope"];
  now: Date;
  preferences: WordbookStudyPreferences;
  schedule: ReviewSchedule;
  events: LearningEvent[];
  fsrs: FsrsContext;
  /** Maximum words in one round (one "group"). */
  groupSize: number;
  /** The book's live words in book order (the in-memory copy the round is built against). */
  words: readonly WordbookWord[];
  /** Words still queued in another unfinished round of this book and mode: never dealt twice. */
  excludeWordIds: ReadonlySet<string>;
};

export const DEFAULT_STUDY_RESOURCE_LIMITS: StudyResourceLimits = {
  maxWordbooksPerClient: 50,
  maxWordsPerClient: 50_000,
  maxDraftsPerClient: 20,
};

const STUDY_ROUND_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STUDY_ROUNDS_PER_CLIENT = 20;
const MAX_PROCESSED_ROUND_OPERATIONS = 2_000;
const MAX_ROUND_UNDO = 20;
const MAX_PERSISTENCE_RETRIES = 8;
const COMMON_PREFIXES = [
  "anti", "auto", "counter", "inter", "micro", "mis", "multi", "non", "over", "post", "pre", "re", "semi", "sub", "super", "trans", "un", "under",
] as const;
const COMMON_SUFFIXES = [
  "ability", "ation", "ible", "able", "ality", "ingly", "ment", "ness", "less", "ful", "tion", "sion", "ance", "ence", "ative", "itive", "ous", "ive", "ize", "ise", "ify", "ing", "ed", "er", "est", "ly",
] as const;

/** Compact per-group import status used by the header badge and import dialog polling. */
export function summarizeImportDraftTasks(drafts: ImportDraft[]): ImportDraftTaskSummary[] {
  const grouped = new Map<string, ImportDraft[]>();
  for (const draft of drafts) {
    const group = grouped.get(draft.groupId) ?? [];
    group.push(draft);
    grouped.set(draft.groupId, group);
  }

  return [...grouped.entries()].flatMap(([groupId, items]) => {
    const group = items.sort((left, right) => left.batchIndex - right.batchIndex);
    const anchor = group.find((draft) => draft.status !== "committed");
    if (!anchor) return [];
    const totalBatches = Math.max(anchor.totalBatches, group.length);
    const processing = group.length < totalBatches || group.some((draft) => draft.status === "processing");
    const entries = group.flatMap((draft) => draft.entries);
    const completedEntries = entries.filter((entry) => entry.status !== "processing"
      && ((entry.status !== "conflict" && entry.status !== "duplicate") || Boolean(entry.entry))).length;
    const problemCount = entries.filter((entry) => entry.status === "invalid" || entry.status === "duplicate" || entry.status === "unmatched" || entry.status === "conflict").length;
    const nextProcessingDraftId = group.find((draft) => draft.status === "processing")?.id;
    const updatedAt = group.reduce((latest, draft) => draft.updatedAt > latest ? draft.updatedAt : latest, anchor.updatedAt);
    return [{
      groupId,
      anchorId: anchor.id,
      title: anchor.title,
      ...(anchor.targetWordbookId ? { targetWordbookId: anchor.targetWordbookId } : {}),
      status: processing ? "processing" as const : "pending" as const,
      batchCount: group.length,
      totalBatches,
      completedBatches: group.filter((draft) => draft.status !== "processing").length,
      totalEntries: entries.length,
      completedEntries,
      problemCount,
      ...(nextProcessingDraftId ? { nextProcessingDraftId } : {}),
      updatedAt,
    }];
  }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export const DEFAULT_ROUND_GROUP_SIZE = 20;
const LEGACY_DEFAULT_EXERCISES = ["self-rating", "meaning-choice"] as const;

/**
 * Resolve stored preferences against today's defaults without rewriting them. Preferences saved
 * by the two-exercise era that still equal that old default (and were never explicitly chosen)
 * now mean the single self-rating pass; any other stored choice is kept as the learner set it.
 */
export function effectiveStudyPreferences(stored: WordbookStudyPreferences | undefined): WordbookStudyPreferences {
  const preferences = clone(stored ?? DEFAULT_WORDBOOK_STUDY_PREFERENCES);
  for (const mode of ["new", "review"] as const) {
    const current = preferences.modes[mode];
    // Order matters: the old release saved re-ticked exercises at the end, so a reversed list was
    // a manual choice. The frontend applies the same exact-order rule.
    const legacyDefault = current.exerciseTypes.length === LEGACY_DEFAULT_EXERCISES.length
      && LEGACY_DEFAULT_EXERCISES.every((exercise, index) => current.exerciseTypes[index] === exercise);
    if (!current.exerciseTypesCustomized && legacyDefault) current.exerciseTypes = ["self-rating"];
  }
  return preferences;
}

function preferencesOf(book: MyWordbook): WordbookStudyPreferences {
  return effectiveStudyPreferences(book.studyPreferences);
}

export function roundGroupSize(preferences: WordbookStudyPreferences): number {
  return Math.min(100, Math.max(5, preferences.plan.groupSize ?? DEFAULT_ROUND_GROUP_SIZE));
}

/** Missed words return after 3-5 other cards, deterministic per task so replays stay stable. */
function retryOffset(taskId: string): number {
  return 3 + (stableHash(taskId) % 3);
}

function roundTaskKey(task: Pick<StudyRoundTask, "wordId" | "exercise">): string {
  return `${task.wordId}:${task.exercise}`;
}

function dueTimestamp(state: Pick<WordStudyState, "nextReviewAt" | "lastStudiedAt">): number {
  const value = state.nextReviewAt ?? state.lastStudiedAt;
  const parsed = value ? Date.parse(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function buildRoundTasks(wordIds: string[], exercises: StudyRound["exerciseTypes"]): StudyRoundTask[] {
  const tasks: StudyRoundTask[] = [];
  exercises.forEach((exercise, exerciseIndex) => {
    // A second pass starts halfway around the list, so the answer just seen for one word is not
    // immediately reused in its other exercise.
    const offset = exerciseIndex === 0 || wordIds.length < 2 ? 0 : Math.ceil(wordIds.length / 2);
    const ordered = offset ? [...wordIds.slice(offset), ...wordIds.slice(0, offset)] : wordIds;
    for (const wordId of ordered) tasks.push({ id: randomUUID(), wordId, exercise });
  });
  return tasks;
}

function stripAffixes(word: string): Set<string> {
  const roots = new Set<string>([word]);
  for (const prefix of COMMON_PREFIXES) {
    if (word.startsWith(prefix) && word.length - prefix.length >= 4) roots.add(word.slice(prefix.length));
  }
  for (const suffix of COMMON_SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= 4) roots.add(word.slice(0, -suffix.length));
  }
  for (const root of [...roots]) {
    for (const suffix of COMMON_SUFFIXES) {
      if (root.endsWith(suffix) && root.length - suffix.length >= 4) roots.add(root.slice(0, -suffix.length));
    }
  }
  return roots;
}

function sharedEdge(left: string, right: string, fromEnd = false): number {
  const a = fromEnd ? [...left].reverse().join("") : left;
  const b = fromEnd ? [...right].reverse().join("") : right;
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length += 1;
  return length;
}

function bigrams(word: string): Set<string> {
  const result = new Set<string>();
  for (let index = 0; index < word.length - 1; index += 1) result.add(word.slice(index, index + 2));
  return result;
}

function lexicalSimilarityWithPrecomputed(
  target: string,
  targetRoots: Set<string>,
  targetBigrams: Set<string>,
  candidate: string,
): number {
  const candidateRoots = stripAffixes(candidate);
  let score = 0;
  for (const root of targetRoots) {
    if (root.length < 4) continue;
    if (candidateRoots.has(root)) {
      score += 120;
      break;
    }
  }
  for (const root of targetRoots) {
    if (root.length < 4) continue;
    if (candidate.includes(root)) {
      score += 70;
      break;
    }
    let matched = false;
    for (const other of candidateRoots) {
      if (other.includes(root)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      score += 70;
      break;
    }
  }
  if (COMMON_PREFIXES.some((prefix) => target.startsWith(prefix) && candidate.startsWith(prefix))) score += 30;
  if (COMMON_SUFFIXES.some((suffix) => target.endsWith(suffix) && candidate.endsWith(suffix))) score += 30;
  score += Math.min(4, sharedEdge(target, candidate)) * 5;
  score += Math.min(4, sharedEdge(target, candidate, true)) * 5;
  const b = bigrams(candidate);
  let shared = 0;
  for (const pair of targetBigrams) if (b.has(pair)) shared += 1;
  score += (shared / Math.max(1, targetBigrams.size + b.size - shared)) * 40;
  score -= Math.abs(target.length - candidate.length) * 1.5;
  return score;
}

function stableHash(value: string): number {
  let result = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 16_777_619);
  }
  return result >>> 0;
}

/**
 * Words reviewed successfully in today's learning day, grouped by the lane they started the day in.
 * Events must be in chronological order per word (store order is chronological).
 */
export function completedReviewLanes(
  events: LearningEvent[],
  context: FsrsContext,
  today: number,
): { protected: Set<string>; regular: Set<string>; backlog: Set<string> } {
  const result = { protected: new Set<string>(), regular: new Set<string>(), backlog: new Set<string>() };
  const history = new Map<string, LearningEvent[]>();
  const startingLane = new Map<string, StudyReviewLane | null>();
  for (const event of events) {
    const bucket = history.get(event.wordId) ?? [];
    const eventDay = learningDayOf(Date.parse(event.occurredAt), context.timeZone);
    if (event.kind === "flashcard" && eventDay === today) {
      if (!startingLane.has(event.wordId)) {
        const ordered = [...bucket].sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
        startingLane.set(event.wordId, studyReviewLane(replayFsrs(ordered, context), new Date(event.occurredAt)));
      }
      if (event.verdict === "know") {
        const lane = startingLane.get(event.wordId);
        if (lane) result[lane].add(event.wordId);
      }
    }
    bucket.push(event);
    history.set(event.wordId, bucket);
  }
  return result;
}

export class StudyResourceLimitError extends Error {
  constructor(public readonly resource: "wordbooks" | "words" | "drafts") {
    super(`Study ${resource} limit exceeded`);
    this.name = "StudyResourceLimitError";
  }
}

export abstract class BaseStore implements StudyStore {
  private statePromise: Promise<State> | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** Set while one sync batch applies its later operations (see syncStudyRound). */
  private skipEventCompaction = false;
  protected constructor(
    protected readonly now: () => Date = () => new Date(),
    private readonly limits: StudyResourceLimits = DEFAULT_STUDY_RESOURCE_LIMITS,
  ) {}
  protected abstract load(): Promise<State>;
  /** Persist one state transition; record-oriented stores can diff against `previous`. */
  protected abstract save(state: State, previous?: State): Promise<void>;
  /** Persistent stores can invalidate cached state after detecting another writer. */
  protected async refreshBeforeOperation(): Promise<void> {}
  protected clearCachedState(): void {
    this.statePromise = undefined;
  }
  /** Startup/readiness can pay the compatibility-view load before serving user traffic. */
  protected async warmCachedState(): Promise<void> {
    await this.state();
  }
  /** Persistence implementations can request a full transition retry after an optimistic conflict. */
  protected shouldRetryPersistenceError(_error: unknown): boolean {
    return false;
  }
  /** Record stores can select only candidate word ids from an indexed projection. */
  protected async selectStudyRoundWordIds(_context: StudyRoundSelectionContext): Promise<string[] | null> {
    return null;
  }

  // --- Accounts & sessions ---
  async createUser(username: string, passwordHash: string, clientId: string): Promise<{ kind: "created"; user: AccountUser } | { kind: "taken" } | { kind: "client-taken" }> { return await this.mutate((state) => {
    const lower = username.toLowerCase();
    if (state.users.some((user) => user.username.toLowerCase() === lower)) return { kind: "taken" as const };
    if (state.users.some((user) => user.clientId === clientId)) return { kind: "client-taken" as const };
    const user: AccountUser = { id: `user-${randomUUID()}`, username, passwordHash, clientId, role: "user", createdAt: this.now().toISOString() };
    state.users.push(user);
    // Registering adopts the requesting anonymous client as the account's data home.
    this.client(state, clientId);
    return { kind: "created" as const, user: clone(user) };
  }); }
  async getUserByUsername(username: string): Promise<AccountUser | null> { return await this.read((state) => { const lower = username.toLowerCase(); const user = state.users.find((item) => item.username.toLowerCase() === lower); return user ? clone(user) : null; }); }
  async getUserById(id: string): Promise<AccountUser | null> { return await this.read((state) => { const user = state.users.find((item) => item.id === id); return user ? clone(user) : null; }); }
  async getUserByClientId(clientId: string): Promise<AccountUser | null> { return await this.read((state) => { const user = state.users.find((item) => item.clientId === clientId); return user ? clone(user) : null; }); }
  async setUserRole(username: string, role: AccountUser["role"]): Promise<AccountUser | null> { return await this.mutate((state) => {
    const lower = username.toLowerCase();
    const user = state.users.find((item) => item.username.toLowerCase() === lower);
    if (!user) return null;
    user.role = role;
    return clone(user);
  }); }
  async updateUserPassword(userId: string, passwordHash: string, keepSessionTokenHash: string): Promise<AccountUser | null> { return await this.mutate((state) => {
    const user = state.users.find((item) => item.id === userId);
    if (!user) return null;
    user.passwordHash = passwordHash;
    state.sessions = state.sessions.filter(
      (session) => session.userId !== userId || session.tokenHash === keepSessionTokenHash,
    );
    return clone(user);
  }); }
  async getUserAvatar(userId: string): Promise<AccountAvatar | null> { return await this.read((state) => {
    const avatar = state.userAvatars[userId];
    return avatar ? clone(avatar) : null;
  }); }
  async getUserAvatarByVersion(version: string): Promise<AccountAvatar | null> { return await this.read((state) => {
    const user = state.users.find((item) => item.avatarVersion === version);
    if (!user) return null;
    const avatar = state.userAvatars[user.id];
    return avatar && avatar.version === version ? clone(avatar) : null;
  }); }
  async setUserAvatar(userId: string, input: AccountAvatarInput | null): Promise<AccountUser | null> { return await this.mutate((state) => {
    const user = state.users.find((item) => item.id === userId);
    if (!user) return null;
    if (input) {
      const avatar = createAccountAvatar(input, this.now().toISOString());
      state.userAvatars[userId] = avatar;
      user.avatarVersion = avatar.version;
    } else {
      delete state.userAvatars[userId];
      delete user.avatarVersion;
    }
    return clone(user);
  }); }
  async exportUserData(userId: string): Promise<unknown | null> { return await this.read((state) => {
    const user = state.users.find((item) => item.id === userId);
    if (!user) return null;
    const avatar = state.userAvatars[user.id];
    return {
      account: { username: user.username, role: user.role, createdAt: user.createdAt, ...(avatar ? { avatar: clone(avatar) } : {}) },
      ...this.mappedExport(state, user.clientId, user.id),
    };
  }); }

  /**
   * Build the export without re-embedding word content. Word content is content-addressed
   * by the same `dictionary_entries` identity used by SQLite persistence, so wordbook words
   * reference `entryId` values into a single deduplicated `dictionary` section instead of
   * carrying full copies. Catalog uploads keep metadata and their `sourceWordbookId` (the
   * words live in the user's `collection`), and revision changes keep only the diff keys.
   */
  private mappedExport(state: State, clientId: string, userId: string) {
    const dictionary: Record<string, StudyWordEntry> = {};
    const referenceWord = (word: WordbookWord): { id: string; addedAt: string; entryId: string } => {
      const { id, addedAt, ...entry } = word;
      const entryId = entryIdOf(entry);
      dictionary[entryId] = entry;
      return { id, addedAt, entryId };
    };
    const referenceDraftEntry = (entry: ImportDraftEntry) => {
      if (!entry.entry) return clone(entry);
      const entryId = entryIdOf(entry.entry);
      dictionary[entryId] = entry.entry;
      const { entry: _entry, ...metadata } = clone(entry);
      return { ...metadata, entryId };
    };
    const client = this.clientView(state, clientId);
    const wordbooks = clone(client.wordbooks).map((book) => ({ ...book, words: book.words.map(referenceWord) }));
    const drafts = clone(client.drafts).map((draft) => ({ ...draft, entries: draft.entries.map(referenceDraftEntry) }));
    const catalogUploads = state.catalog
      .filter((book) => book.authorUserId === userId)
      .map((book) => {
        const { words: _words, ...metadata } = clone(book);
        return metadata;
      });
    const revisions = state.revisions
      .filter((revision) => revision.authorUserId === userId || revision.committerUserId === userId)
      .map((revision) => ({
        ...clone(revision),
        changes: revision.changes.map((change) => ({ kind: change.kind, key: change.key })),
      }));
    return {
      collection: { ...clone(client), wordbooks, drafts },
      dictionary,
      catalogUploads,
      contributions: clone(state.contributions.filter((contribution) => contribution.contributorUserId === userId)),
      revisions,
    };
  }
  async deleteUser(userId: string): Promise<boolean> { return await this.mutate((state) => {
    const index = state.users.findIndex((item) => item.id === userId);
    if (index < 0) return false;
    const [user] = state.users.splice(index, 1);
    if (!user) return false;
    delete state.userAvatars[user.id];
    state.sessions = state.sessions.filter((session) => session.userId !== userId);
    delete state.clients[user.clientId];
    const removedCatalogIds = new Set(
      state.catalog.filter((book) => book.authorUserId === userId || book.ownerClientId === user.clientId).map((book) => book.id),
    );
    state.catalog = state.catalog.filter((book) => !removedCatalogIds.has(book.id));
    state.revisions = state.revisions.filter((revision) => !removedCatalogIds.has(revision.catalogId));
    state.contributions = state.contributions.filter((contribution) => {
      if (removedCatalogIds.has(contribution.catalogId)) return false;
      if (contribution.contributorUserId !== userId) return true;
      if (contribution.status !== "merged") return false;
      delete contribution.contributorUserId;
      contribution.contributor = "已注销用户";
      return true;
    });
    for (const revision of state.revisions) {
      if (revision.authorUserId === userId) {
        delete revision.authorUserId;
        revision.author = "已注销用户";
      }
      if (revision.committerUserId === userId) {
        delete revision.committerUserId;
        revision.committer = "已注销用户";
      }
    }
    for (const client of Object.values(state.clients)) {
      client.favorites = client.favorites.filter((id) => !removedCatalogIds.has(id));
    }
    return true;
  }); }
  async createSession(tokenHash: string, userId: string, expiresAt: string): Promise<void> { await this.mutate((state) => {
    const now = this.now();
    state.sessions = state.sessions.filter((session) => session.tokenHash !== tokenHash && Date.parse(session.expiresAt) > now.getTime());
    state.sessions.push({ tokenHash, userId, expiresAt, createdAt: now.toISOString() });
  }); }
  async getSession(tokenHash: string, now: Date): Promise<{ user: AccountUser; expiresAt: string } | null> {
    // A live session is a pure read; only an expired one triggers a write (its deletion).
    const found = await this.read((state) => {
      const session = state.sessions.find((item) => item.tokenHash === tokenHash);
      if (!session) return { value: null, expired: false };
      if (Date.parse(session.expiresAt) <= now.getTime()) return { value: null, expired: true };
      const user = state.users.find((item) => item.id === session.userId);
      return { value: user ? { user: clone(user), expiresAt: session.expiresAt } : null, expired: false };
    });
    if (found.expired) await this.deleteSession(tokenHash);
    return found.value;
  }
  async deleteSession(tokenHash: string): Promise<void> { await this.mutate((state) => { state.sessions = state.sessions.filter((session) => session.tokenHash !== tokenHash); }); }
  async mergeClients(fromClientId: string, intoClientId: string): Promise<void> { await this.mutate((state) => {
    if (fromClientId === intoClientId) return;
    const source = state.clients[fromClientId];
    if (!source || (!source.wordbooks.length && !source.events.length && !source.drafts.length && !source.favorites.length && !source.studySettings && !source.studyRounds.length)) return;
    const target = this.client(state, intoClientId);
    const incoming = clone(source);
    // A migrated/crafted data file can contain ids that already exist in the account
    // home. Remap only colliding ids and rewrite every dependent reference.
    const usedBookIds = new Set(target.wordbooks.map((book) => book.id));
    const usedWordIds = new Set(target.wordbooks.flatMap((book) => book.words.map((word) => word.id)));
    const usedEventIds = new Set(target.events.map((event) => event.id));
    const usedDraftIds = new Set(target.drafts.map((draft) => draft.id));
    const usedDraftEntryIds = new Set(target.drafts.flatMap((draft) => draft.entries.map((entry) => entry.id)));
    const usedRoundIds = new Set(target.studyRounds.map((round) => round.id));
    const usedRoundTaskIds = new Set(target.studyRounds.flatMap((round) => round.queue.map((task) => task.id)));
    const bookIds = new Map<string, string>();
    const wordIds = new Map<string, string>();
    for (const book of incoming.wordbooks) {
      const oldBookId = book.id;
      if (usedBookIds.has(book.id)) book.id = `my-${randomUUID()}`;
      usedBookIds.add(book.id);
      bookIds.set(oldBookId, book.id);
      for (const word of book.words) {
        const oldWordId = word.id;
        if (usedWordIds.has(word.id)) word.id = randomUUID();
        usedWordIds.add(word.id);
        wordIds.set(`${oldBookId}:${oldWordId}`, word.id);
      }
    }
    for (const event of incoming.events) {
      const oldBookId = event.wordbookId;
      event.wordbookId = bookIds.get(oldBookId) ?? oldBookId;
      event.wordId = wordIds.get(`${oldBookId}:${event.wordId}`) ?? event.wordId;
      if (usedEventIds.has(event.id)) event.id = randomUUID();
      usedEventIds.add(event.id);
    }
    for (const draft of incoming.drafts) {
      if (usedDraftIds.has(draft.id)) draft.id = `draft-${randomUUID()}`;
      usedDraftIds.add(draft.id);
      if (draft.targetWordbookId) draft.targetWordbookId = bookIds.get(draft.targetWordbookId) ?? draft.targetWordbookId;
      for (const entry of draft.entries) {
        if (usedDraftEntryIds.has(entry.id)) entry.id = randomUUID();
        usedDraftEntryIds.add(entry.id);
      }
    }
    for (const round of incoming.studyRounds) {
      const oldBookId = round.wordbookId;
      round.wordbookId = bookIds.get(oldBookId) ?? oldBookId;
      round.wordIds = round.wordIds.map((wordId) => wordIds.get(`${oldBookId}:${wordId}`) ?? wordId);
      round.queue = round.queue.map((task) => {
        const id = usedRoundTaskIds.has(task.id) ? randomUUID() : task.id;
        usedRoundTaskIds.add(id);
        return { ...task, id, wordId: wordIds.get(`${oldBookId}:${task.wordId}`) ?? task.wordId };
      });
      round.completedWordIds = round.completedWordIds.map((wordId) => wordIds.get(`${oldBookId}:${wordId}`) ?? wordId);
      round.masteredWordIds = round.masteredWordIds.map((wordId) => wordIds.get(`${oldBookId}:${wordId}`) ?? wordId);
      round.vagueWordIds = round.vagueWordIds.map((wordId) => wordIds.get(`${oldBookId}:${wordId}`) ?? wordId);
      round.unknownWordIds = round.unknownWordIds.map((wordId) => wordIds.get(`${oldBookId}:${wordId}`) ?? wordId);
      round.passedTaskKeys = round.passedTaskKeys.map((key) => {
        const separator = key.lastIndexOf(":");
        if (separator < 0) return key;
        const oldWordId = key.slice(0, separator);
        return `${wordIds.get(`${oldBookId}:${oldWordId}`) ?? oldWordId}:${key.slice(separator + 1)}`;
      });
      if (usedRoundIds.has(round.id)) round.id = randomUUID();
      usedRoundIds.add(round.id);
      // Undo entries hold pre-merge event, word and task ids; replaying one against the account
      // could retract the account's own history. Answers given before sign-in are final.
      delete round.undo;
    }
    target.wordbooks.push(...incoming.wordbooks);
    target.events.push(...incoming.events);
    target.drafts.push(...incoming.drafts);
    const activeKeys = new Set(
      target.studyRounds
        .filter((round) => !round.completedAt && Date.parse(round.expiresAt) > this.now().getTime())
        .map((round) => `${round.wordbookId}:${round.mode}:${round.scope}`),
    );
    target.studyRounds.push(...incoming.studyRounds.filter((round) => {
      const key = `${round.wordbookId}:${round.mode}:${round.scope}`;
      if (!round.completedAt && Date.parse(round.expiresAt) > this.now().getTime() && activeKeys.has(key)) return false;
      activeKeys.add(key);
      return true;
    }));
    target.favorites = [...new Set([...target.favorites, ...source.favorites])];
    // Existing account settings win when a new browser signs in. A legacy account
    // with no cloud settings adopts the anonymous browser's first synced values.
    if (!target.studySettings && incoming.studySettings) target.studySettings = incoming.studySettings;
    // Owned catalog listings follow the merged client home; author attribution is untouched.
    for (const book of state.catalog) if (book.ownerClientId === fromClientId) {
      book.ownerClientId = intoClientId;
      if (book.sourceWordbookId) book.sourceWordbookId = bookIds.get(book.sourceWordbookId) ?? book.sourceWordbookId;
    }
    // Anonymous and account identities may both have adopted the same catalog
    // before login. Collapse them to one durable adopter and recompute the count.
    for (const book of state.catalog) {
      const adopters = new Set(book.adopterClientIds ?? []);
      if (!adopters.delete(fromClientId)) continue;
      adopters.add(intoClientId);
      book.adopterClientIds = [...adopters];
      book.uses = (book.legacyUses ?? 0) + adopters.size;
    }
    // The now-empty source home is retired so a repeat merge is a no-op.
    delete state.clients[fromClientId];
  }); }

  // --- Catalog & marketplace ---
  async listCatalog(clientId: string, query: CatalogQuery): Promise<CatalogCard[]> { return await this.read((state) => {
    const client = this.clientView(state, clientId); const q = query.q?.toLowerCase();
    // The public marketplace lists public entries only; unlisted/private stay off the shelves.
    const books = state.catalog.filter((book) => book.visibility === "public" && (!q || `${book.title} ${book.description} ${book.author}`.toLowerCase().includes(q)) && (!query.exam || book.exams.includes(query.exam)) && (!query.goal || book.goals.includes(query.goal)));
    const ordered = [...books].sort((a, b) => query.sort === "hot" ? b.uses - a.uses : query.sort === "newest" ? b.updatedAt.localeCompare(a.updatedAt) : query.sort === "rating" ? b.rating - a.rating : b.uses - a.uses);
    return ordered.map((book) => this.catalogCard(state, book, client, clientId));
  }); }
  async listFavorites(clientId: string): Promise<CatalogCard[]> { return await this.read((state) => {
    const client = this.clientView(state, clientId);
    // Keep an already-favorited unlisted entry manageable, while private remains owner-only.
    return state.catalog.filter((book) => client.favorites.includes(book.id) && (book.visibility !== "private" || book.ownerClientId === clientId)).map((book) => this.catalogCard(state, book, client, clientId));
  }); }
  async listUploads(clientId: string): Promise<CatalogCard[]> { return await this.read((state) => { const client = this.clientView(state, clientId); return state.catalog.filter((book) => book.ownerClientId === clientId).map((book) => this.catalogCard(state, book, client, clientId)); }); }
  async getCatalog(clientId: string, id: string) { return await this.read((state) => {
    const found = state.catalog.find((book) => book.id === id);
    if (!found || !visibleTo(found, clientId)) return null;
    return { ...this.catalogCard(state, found, this.clientView(state, clientId), clientId), words: clone(found.words) };
  }); }
  async getCatalogSummary(clientId: string, id: string): Promise<CatalogCard | null> { return await this.read((state) => {
    const found = state.catalog.find((book) => book.id === id);
    if (!found || !visibleTo(found, clientId)) return null;
    return this.catalogCard(state, found, this.clientView(state, clientId), clientId);
  }); }
  async listCatalogWords(clientId: string, id: string, query: CatalogWordsQuery): Promise<CatalogWordsPage | null> { return await this.read((state) => {
    const found = state.catalog.find((book) => book.id === id);
    if (!found || !visibleTo(found, clientId)) return null;
    const normalized = query.q?.toLowerCase();
    const matching = normalized
      ? found.words.filter((entry) => [
        entry.word,
        entry.phonetic,
        entry.zhMeaning,
        ...entry.meanings.flatMap((meaning) => [meaning.pos, meaning.definition, meaning.example]),
      ].filter(Boolean).join(" ").toLowerCase().includes(normalized))
      : found.words;
    const total = matching.length;
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
    const page = Math.min(query.page, totalPages);
    const start = (page - 1) * query.pageSize;
    return {
      items: clone(matching.slice(start, start + query.pageSize)),
      total,
      page,
      pageSize: query.pageSize,
      totalPages,
    };
  }); }
  async toggleFavorite(clientId: string, id: string): Promise<{ favorited: boolean; favoriteCount: number } | null> { return await this.mutateClient(clientId, (state) => {
    const book = state.catalog.find((item) => item.id === id);
    const client = this.client(state, clientId); const index = client.favorites.indexOf(id);
    if (!book || (index < 0 && !visibleTo(book, clientId)) || (index >= 0 && book.visibility === "private" && book.ownerClientId !== clientId)) return null;
    if (index >= 0) { client.favorites.splice(index, 1); return { favorited: false, favoriteCount: this.favoriteCount(state, id) }; }
    client.favorites.push(id); return { favorited: true, favoriteCount: this.favoriteCount(state, id) };
  }); }
  async addCatalogToMine(clientId: string, id: string): Promise<{ wordbook: MyWordbookCard; created: boolean } | null> { return await this.mutate((state) => {
    const source = state.catalog.find((book) => book.id === id); if (!source || !visibleTo(source, clientId)) return null;
    const client = this.client(state, clientId); const existing = client.wordbooks.find((book) => !book.deletedAt && book.sourceCatalogId === id);
    if (existing) return { wordbook: this.wordbookCard(state, client, existing), created: false };
    this.recordAdoption(source, clientId); const at = this.now().toISOString();
    const book: MyWordbook = {
      id: `my-${randomUUID()}`,
      title: source.title,
      description: source.description,
      sourceCatalogId: source.id,
      sourceRevisionId: source.headRevisionId,
      createdAt: at,
      updatedAt: at,
      words: toWordbookWords(source.words, at),
    };
    client.wordbooks.push(book); return { wordbook: this.wordbookCard(state, client, book), created: true };
  }); }
  async uploadCatalog(clientId: string, input: UploadCatalogWordbookInput): Promise<CatalogCard | null> { return await this.mutate((state) => {
    const client = this.client(state, clientId); const source = input.sourceWordbookId ? client.wordbooks.find((item) => item.id === input.sourceWordbookId && !item.deletedAt) : undefined;
    if (input.sourceWordbookId && !source) return null;
    const now = this.now().toISOString();
    const revisionId = `revision-${randomUUID()}`;
    const words = source ? toCatalogWords(source.words) : clone(input.words ?? []);
    const book: CatalogWordbook = {
      id: `catalog-${randomUUID()}`,
      title: input.title ?? source?.title ?? "",
      description: input.description ?? source?.description ?? "",
      // An authenticated upload is attributed to its username; anonymous uploads read "匿名".
      author: input.author?.username ?? "匿名", exams: input.exams ?? [], goals: input.goals ?? [], rating: 0, uses: 0, createdAt: now, updatedAt: now,
      headRevisionId: revisionId,
      visibility: input.visibility ?? "public",
      shareCode: this.shareCode(state), words, ownerClientId: clientId,
      ...(input.author ? { authorUserId: input.author.userId } : {}),
      ...(source ? { sourceWordbookId: source.id } : {}),
    };
    const changes = diffCatalogWords([], words);
    state.revisions.push({
      id: revisionId,
      catalogId: book.id,
      kind: "initial",
      message: input.message ?? "首次发布",
      ...(input.author ? { authorUserId: input.author.userId } : {}),
      author: input.author?.username ?? "匿名",
      createdAt: now,
      changes,
      stats: catalogDiffStats(changes),
    });
    state.catalog.push(book);
    return this.catalogCard(state, book, client, clientId);
  }); }
  async upsertSeedCatalog(clientId: string, input: UploadCatalogWordbookInput & { seedKey: string; author: { userId: string; username: string } }): Promise<CatalogCard> { return await this.mutate((state) => {
    const client = this.client(state, clientId);
    const existing = state.catalog.find((book) => book.seedKey === input.seedKey);
    if (existing) {
      const previousWords = clone(existing.words);
      const nextTitle = input.title ?? existing.title;
      const nextDescription = input.description ?? existing.description;
      const nextExams = clone(input.exams ?? []);
      const nextGoals = clone(input.goals ?? []);
      const nextWords = clone(input.words ?? []);
      const metadataChanged = existing.title !== nextTitle
        || existing.description !== nextDescription
        || JSON.stringify(existing.exams) !== JSON.stringify(nextExams)
        || JSON.stringify(existing.goals) !== JSON.stringify(nextGoals);
      existing.title = input.title ?? existing.title;
      existing.description = input.description ?? existing.description;
      existing.exams = nextExams;
      existing.goals = nextGoals;
      existing.words = nextWords;
      existing.visibility = "public";
      existing.author = input.author.username;
      existing.authorUserId = input.author.userId;
      existing.ownerClientId = clientId;
      const now = this.now().toISOString();
      const sourceId = `my-seed-${input.seedKey}`;
      const source = this.upsertSeedSource(client, sourceId, input.title ?? existing.title, input.description ?? existing.description, input.words ?? [], now);
      existing.sourceWordbookId = source.id;
      const changes = diffCatalogWords(previousWords, nextWords);
      if (metadataChanged || changes.length) {
        const revision: CatalogRevision = {
          id: `revision-${randomUUID()}`,
          catalogId: existing.id,
          parentRevisionId: existing.headRevisionId,
          kind: "update",
          message: input.message ?? "更新词书",
          authorUserId: input.author.userId,
          author: input.author.username,
          createdAt: now,
          changes,
          stats: catalogDiffStats(changes),
        };
        state.revisions.push(revision);
        existing.headRevisionId = revision.id;
        existing.updatedAt = now;
      }
      return this.catalogCard(state, existing, client, clientId);
    }
    const now = this.now().toISOString();
    const revisionId = `revision-${randomUUID()}`;
    const sourceId = `my-seed-${input.seedKey}`;
    const source = this.upsertSeedSource(client, sourceId, input.title ?? "", input.description ?? "", input.words ?? [], now);
    const book: CatalogWordbook = {
      id: `catalog-seed-${input.seedKey}`,
      seedKey: input.seedKey,
      title: input.title ?? "",
      description: input.description ?? "",
      author: input.author.username,
      authorUserId: input.author.userId,
      exams: clone(input.exams ?? []),
      goals: clone(input.goals ?? []),
      rating: 0,
      uses: 0,
      createdAt: now,
      updatedAt: now,
      headRevisionId: revisionId,
      visibility: "public",
      shareCode: this.shareCode(state),
      words: clone(input.words ?? []),
      ownerClientId: clientId,
      sourceWordbookId: source.id,
      legacyUses: 0,
      adopterClientIds: [],
    };
    const changes = diffCatalogWords([], book.words);
    state.revisions.push({
      id: revisionId,
      catalogId: book.id,
      kind: "initial",
      message: input.message ?? "首次发布",
      authorUserId: input.author.userId,
      author: input.author.username,
      createdAt: now,
      changes,
      stats: catalogDiffStats(changes),
    });
    state.catalog.push(book);
    return this.catalogCard(state, book, client, clientId);
  }); }
  async updateCatalog(clientId: string, id: string, input: UpdateCatalogWordbookInput): Promise<CatalogUpdateMutationResult> { return await this.mutate((state) => {
    const catalog = state.catalog.find((item) => item.id === id && item.ownerClientId === clientId);
    if (!catalog) return { kind: "not-found" };
    const client = this.client(state, clientId);
    if (catalog.visibility === "public" && input.visibility !== undefined && input.visibility !== "public") {
      const openContributionCount = state.contributions.filter(
        (contribution) => contribution.catalogId === catalog.id && contribution.status === "open",
      ).length;
      if (openContributionCount > 0) return { kind: "open-contributions", openContributionCount };
    }
    if (input.sourceWordbookId !== undefined) {
      if (!input.expectedHeadRevisionId) {
        return { kind: "head-required", headRevisionId: catalog.headRevisionId };
      }
      if (input.expectedHeadRevisionId !== catalog.headRevisionId) {
        return { kind: "stale", headRevisionId: catalog.headRevisionId };
      }
      const linkedSource = catalog.sourceWordbookId
        ? client.wordbooks.find((item) => item.id === catalog.sourceWordbookId && !item.deletedAt)
        : undefined;
      if (linkedSource && linkedSource.id !== input.sourceWordbookId) {
        return {
          kind: "source-mismatch",
          headRevisionId: catalog.headRevisionId,
          sourceWordbookId: linkedSource.id,
        };
      }
    }
    const source = input.sourceWordbookId
      ? client.wordbooks.find((item) => item.id === input.sourceWordbookId && !item.deletedAt)
      : undefined;
    if (input.sourceWordbookId && !source) return { kind: "not-found" };
    const previousWords = clone(catalog.words);
    const previousTitle = catalog.title;
    const previousDescription = catalog.description;
    const previousExams = clone(catalog.exams);
    const previousGoals = clone(catalog.goals);
    if (source) { catalog.words = toCatalogWords(source.words); catalog.sourceWordbookId = source.id; }
    if (input.title !== undefined) catalog.title = input.title;
    if (input.description !== undefined) catalog.description = input.description;
    if (input.exams !== undefined) catalog.exams = clone(input.exams);
    if (input.goals !== undefined) catalog.goals = clone(input.goals);
    if (input.visibility !== undefined) catalog.visibility = input.visibility;
    // Going public (or any authenticated edit) re-attributes the entry to the acting account.
    if (input.author !== undefined) { catalog.author = input.author.username; catalog.authorUserId = input.author.userId; }
    const changes = diffCatalogWords(previousWords, catalog.words);
    const metadataChanged = previousTitle !== catalog.title
      || previousDescription !== catalog.description
      || JSON.stringify(previousExams) !== JSON.stringify(catalog.exams)
      || JSON.stringify(previousGoals) !== JSON.stringify(catalog.goals);
    const snapshotUpdated = changes.length > 0 || metadataChanged;
    if (snapshotUpdated) {
      const at = this.now().toISOString();
      const revision: CatalogRevision = {
        id: `revision-${randomUUID()}`,
        catalogId: catalog.id,
        parentRevisionId: catalog.headRevisionId,
        kind: "update",
        message: input.message ?? "更新词书",
        ...(input.author ? { authorUserId: input.author.userId } : {}),
        author: input.author?.username ?? catalog.author,
        createdAt: at,
        changes,
        stats: catalogDiffStats(changes),
      };
      state.revisions.push(revision);
      catalog.headRevisionId = revision.id;
      catalog.updatedAt = at;
    }
    return { kind: "updated", catalog: this.catalogCard(state, catalog, client, clientId) };
  }); }
  async importShareCode(clientId: string, shareCode: string): Promise<{ wordbook: MyWordbookCard; created: boolean } | null> {
    // This is intentionally one mutation instead of delegating to direct-id add:
    // unlisted is valid here, and the lookup/use increment/copy must share one state snapshot.
    return await this.mutate((state) => {
      const source = state.catalog.find((book) => book.shareCode === shareCode && book.visibility !== "private");
      if (!source) return null;
      const client = this.client(state, clientId);
      const existing = client.wordbooks.find((book) => !book.deletedAt && book.sourceCatalogId === source.id);
      if (existing) return { wordbook: this.wordbookCard(state, client, existing), created: false };
      this.recordAdoption(source, clientId);
      const at = this.now().toISOString();
      const book: MyWordbook = {
        id: `my-${randomUUID()}`, title: source.title, description: source.description,
        sourceCatalogId: source.id, sourceRevisionId: source.headRevisionId,
        createdAt: at, updatedAt: at, words: toWordbookWords(source.words, at),
      };
      client.wordbooks.push(book);
      return { wordbook: this.wordbookCard(state, client, book), created: true };
    });
  }

  // --- Catalog collaboration, immutable revisions, and reverts ---
  async getContributionPreview(clientId: string, userId: string, wordbookId: string): Promise<ContributionPreview | null> {
    return await this.read((state) => {
      const result = this.contributionPreview(state, clientId, userId, wordbookId);
      return result.kind === "ready" ? clone(result.preview) : null;
    });
  }

  async createContribution(
    clientId: string,
    author: CatalogAuthor,
    catalogId: string,
    input: CreateCatalogContributionInput,
  ): Promise<ContributionMutationResult> {
    return await this.mutate((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      if (!catalog) return { kind: "not-found" };
      if (!this.collaborationEnabled(state, catalog)) return { kind: "disabled" };
      const client = this.client(state, clientId);
      const source = client.wordbooks.find(
        (book) => !book.deletedAt && book.sourceCatalogId === catalogId,
      );
      if (!source) return { kind: "not-found" };
      const previewResult = this.contributionPreview(state, clientId, author.userId, source.id);
      if (previewResult.kind === "disabled") return { kind: "disabled" };
      if (previewResult.kind !== "ready") return { kind: "not-found" };
      const preview = previewResult.preview;
      if (
        input.expectedHeadRevisionId !== preview.expectedHeadRevisionId
        || input.expectedSourceUpdatedAt !== preview.expectedSourceUpdatedAt
      ) {
        return {
          kind: "stale",
          headRevisionId: preview.expectedHeadRevisionId,
          sourceUpdatedAt: preview.expectedSourceUpdatedAt,
        };
      }
      const duplicate = state.contributions.find(
        (contribution) => contribution.catalogId === catalogId
          && contribution.contributorUserId === author.userId
          && contribution.status === "open",
      );
      if (duplicate) return { kind: "duplicate-open", contributionId: duplicate.id };
      if (!preview.changes.length) return { kind: "empty" };
      if (preview.changes.length > 500) return { kind: "too-large", count: preview.changes.length };
      const at = this.now().toISOString();
      const contribution: CatalogContribution = {
        id: `contribution-${randomUUID()}`,
        catalogId,
        sourceWordbookId: source.id,
        contributorUserId: author.userId,
        contributor: author.username,
        baseRevisionId: preview.baseRevisionId,
        submittedHeadRevisionId: preview.headRevisionId,
        title: input.title,
        description: input.description ?? "",
        status: "open",
        changes: clone(preview.changes),
        stats: catalogDiffStats(preview.changes),
        createdAt: at,
        updatedAt: at,
      };
      state.contributions.push(contribution);
      return {
        kind: "created",
        contribution: this.contributionView(catalog, contribution, author.userId),
      };
    });
  }

  async listCatalogContributions(
    clientId: string,
    userId: string | undefined,
    catalogId: string,
    query: CursorQuery,
  ): Promise<CursorPage<CatalogContributionView> | null> {
    return await this.read((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      if (!catalog || (catalog.visibility !== "public" && catalog.ownerClientId !== clientId)) return null;
      const contributions = state.contributions
        .filter((contribution) => contribution.catalogId === catalogId)
        .map((contribution) => this.contributionView(catalog, contribution, userId));
      return this.paginate(contributions, query);
    });
  }

  async getCatalogContribution(
    clientId: string,
    userId: string | undefined,
    catalogId: string,
    contributionId: string,
  ): Promise<CatalogContributionView | null> {
    return await this.read((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const contribution = state.contributions.find(
        (item) => item.id === contributionId && item.catalogId === catalogId,
      );
      if (!catalog || !contribution) return null;
      const canSee = catalog.visibility === "public"
        || catalog.ownerClientId === clientId
        || contribution.contributorUserId === userId;
      return canSee ? this.contributionView(catalog, contribution, userId) : null;
    });
  }

  async mergeContribution(
    clientId: string,
    author: CatalogAuthor,
    catalogId: string,
    contributionId: string,
    input: ResolveCatalogContributionInput,
  ): Promise<ContributionMutationResult> {
    return await this.mutate((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const contribution = state.contributions.find(
        (item) => item.id === contributionId && item.catalogId === catalogId,
      );
      if (!catalog || !contribution || contribution.status !== "open") return { kind: "not-found" };
      if (catalog.authorUserId !== author.userId || catalog.ownerClientId !== clientId) return { kind: "forbidden" };
      if (!this.collaborationEnabled(state, catalog)) return { kind: "disabled" };
      if (input.expectedHeadRevisionId && input.expectedHeadRevisionId !== catalog.headRevisionId) {
        return { kind: "stale", headRevisionId: catalog.headRevisionId };
      }
      const validated = validateContributionMerge(catalog.words, contribution.changes);
      if (!validated.changes.length) return { kind: "empty" };
      const ownerClient = this.client(state, clientId);
      const source = ownerClient.wordbooks.find(
        (book) => book.id === catalog.sourceWordbookId && !book.deletedAt,
      );
      if (!source) return { kind: "disabled" };
      const conflicts = [
        ...validated.conflicts,
        ...this.sourceConflicts(source, catalog.words, validated.changes),
      ];
      if (conflicts.length) return { kind: "conflict", conflicts };

      const at = this.now().toISOString();
      catalog.words = applyCatalogChanges(catalog.words, validated.changes);
      this.applyChangesToSource(ownerClient, source, validated.changes, at);
      const revision: CatalogRevision = {
        id: `revision-${randomUUID()}`,
        catalogId,
        parentRevisionId: catalog.headRevisionId,
        kind: "merge",
        message: contribution.title,
        ...(contribution.contributorUserId ? { authorUserId: contribution.contributorUserId } : {}),
        author: contribution.contributor,
        committerUserId: author.userId,
        committer: author.username,
        createdAt: at,
        changes: clone(validated.changes),
        stats: catalogDiffStats(validated.changes),
        contributionId: contribution.id,
      };
      state.revisions.push(revision);
      catalog.headRevisionId = revision.id;
      catalog.updatedAt = at;
      contribution.status = "merged";
      contribution.updatedAt = at;
      contribution.handledAt = at;
      contribution.handledByUserId = author.userId;
      contribution.handledBy = author.username;
      contribution.mergedRevisionId = revision.id;
      if (input.resolutionNote) contribution.resolutionNote = input.resolutionNote;
      return {
        kind: "updated",
        contribution: this.contributionView(catalog, contribution, author.userId),
      };
    });
  }

  async closeContribution(
    clientId: string,
    author: CatalogAuthor,
    catalogId: string,
    contributionId: string,
    input: ResolveCatalogContributionInput,
  ): Promise<ContributionMutationResult> {
    return await this.mutate((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const contribution = state.contributions.find(
        (item) => item.id === contributionId && item.catalogId === catalogId,
      );
      if (!catalog || !contribution || contribution.status !== "open") return { kind: "not-found" };
      const owner = catalog.authorUserId === author.userId && catalog.ownerClientId === clientId;
      const contributor = contribution.contributorUserId === author.userId;
      if (!owner && !contributor) return { kind: "forbidden" };
      const at = this.now().toISOString();
      contribution.status = "closed";
      contribution.updatedAt = at;
      contribution.handledAt = at;
      contribution.handledByUserId = author.userId;
      contribution.handledBy = author.username;
      if (input.resolutionNote) contribution.resolutionNote = input.resolutionNote;
      return {
        kind: "updated",
        contribution: this.contributionView(catalog, contribution, author.userId),
      };
    });
  }

  async listCatalogRevisions(
    clientId: string,
    userId: string | undefined,
    catalogId: string,
    query: CursorQuery,
  ): Promise<CursorPage<CatalogRevisionView> | null> {
    return await this.read((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      if (!catalog || !visibleTo(catalog, clientId)) return null;
      const revisions = state.revisions
        .filter((revision) => revision.catalogId === catalogId)
        .map((revision) => this.revisionView(state, catalog, revision, userId));
      return this.paginate(revisions, query);
    });
  }

  async getCatalogRevision(
    clientId: string,
    userId: string | undefined,
    catalogId: string,
    revisionId: string,
  ): Promise<CatalogRevisionView | null> {
    return await this.read((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const revision = state.revisions.find(
        (item) => item.id === revisionId && item.catalogId === catalogId,
      );
      if (!catalog || !revision || !visibleTo(catalog, clientId)) return null;
      return this.revisionView(state, catalog, revision, userId);
    });
  }

  async getRevertPreview(
    clientId: string,
    userId: string,
    catalogId: string,
    revisionId: string,
  ): Promise<RevertPreview | null> {
    return await this.read((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const target = state.revisions.find(
        (revision) => revision.id === revisionId && revision.catalogId === catalogId,
      );
      if (!catalog || !target || catalog.authorUserId !== userId || catalog.ownerClientId !== clientId) return null;
      if (!this.collaborationEnabled(state, catalog)) return null;
      return this.revertPreview(state, catalog, target);
    });
  }

  async revertRevision(
    clientId: string,
    author: CatalogAuthor,
    catalogId: string,
    revisionId: string,
    input: RevertRevisionInput,
  ): Promise<RevisionMutationResult> {
    return await this.mutate((state) => {
      const catalog = state.catalog.find((book) => book.id === catalogId);
      const target = state.revisions.find(
        (revision) => revision.id === revisionId && revision.catalogId === catalogId,
      );
      if (!catalog || !target) return { kind: "not-found" };
      if (catalog.authorUserId !== author.userId || catalog.ownerClientId !== clientId) return { kind: "forbidden" };
      if (!this.collaborationEnabled(state, catalog)) return { kind: "disabled" };
      if (input.expectedHeadRevisionId !== catalog.headRevisionId) {
        return { kind: "stale", headRevisionId: catalog.headRevisionId };
      }
      const preview = this.revertPreview(state, catalog, target);
      if (preview.conflicts.length) return { kind: "conflict", conflicts: preview.conflicts };
      if (preview.alreadyReverted || !preview.changes.length) return { kind: "already-reverted" };
      const ownerClient = this.client(state, clientId);
      const source = ownerClient.wordbooks.find(
        (book) => book.id === catalog.sourceWordbookId && !book.deletedAt,
      );
      if (!source) return { kind: "disabled" };
      const at = this.now().toISOString();
      catalog.words = applyCatalogChanges(catalog.words, preview.changes);
      this.applyChangesToSource(ownerClient, source, preview.changes, at);
      const revision: CatalogRevision = {
        id: `revision-${randomUUID()}`,
        catalogId,
        parentRevisionId: catalog.headRevisionId,
        kind: "revert",
        message: input.message ?? `回滚 ${target.id.slice(-8)}`,
        authorUserId: author.userId,
        author: author.username,
        committerUserId: author.userId,
        committer: author.username,
        createdAt: at,
        changes: clone(preview.changes),
        stats: catalogDiffStats(preview.changes),
        revertsRevisionId: target.id,
      };
      state.revisions.push(revision);
      catalog.headRevisionId = revision.id;
      catalog.updatedAt = at;
      return { kind: "updated", revision: this.revisionView(state, catalog, revision, author.userId) };
    });
  }

  async listAccountContributions(
    clientId: string,
    userId: string,
    scope: "review" | "authored",
    query: CursorQuery,
  ): Promise<CursorPage<CatalogContributionView> & { openCount: number }> {
    return await this.read((state) => {
      const contributions = state.contributions.filter((contribution) => {
        const catalog = state.catalog.find((book) => book.id === contribution.catalogId);
        return catalog && (scope === "review"
          ? catalog.authorUserId === userId && catalog.ownerClientId === clientId
          : contribution.contributorUserId === userId);
      });
      const openCount = contributions.filter((contribution) => contribution.status === "open").length;
      const views = contributions.map((contribution) => {
        const catalog = state.catalog.find((book) => book.id === contribution.catalogId)!;
        return this.contributionView(catalog, contribution, userId);
      });
      return { ...this.paginate(views, query), openCount };
    });
  }

  // --- Private collection ---
  async getStudySettings(clientId: string): Promise<SyncedStudySettings | null> {
    return await this.read((state) => {
      const settings = this.clientView(state, clientId).studySettings;
      return settings ? clone(settings) : null;
    });
  }
  async updateStudySettings(clientId: string, input: UpdateStudySettingsInput): Promise<SyncedStudySettings> {
    return await this.mutateClient(clientId, (state) => {
      const client = this.client(state, clientId);
      const current = client.studySettings ?? {
        shortcuts: {
          unknown: "1",
          vague: "2",
          pronounce: "tab",
          known: "3",
          mastered: "r",
          flip: " ",
          dictationPronounce: "tab",
        },
        pronunciation: { accent: "gb" as const },
        updatedAt: this.now().toISOString(),
      };
      const timeZone = input.timeZone ?? current.timeZone;
      const settings: SyncedStudySettings = {
        shortcuts: clone(input.shortcuts ?? current.shortcuts),
        pronunciation: clone(input.pronunciation ?? current.pronunciation),
        ...(timeZone ? { timeZone } : {}),
        updatedAt: this.now().toISOString(),
      };
      client.studySettings = settings;
      return clone(settings);
    });
  }
  async listMyWordbooks(clientId: string, trash: boolean): Promise<MyWordbookCard[]> { return await this.read((state) => {
    const client = this.clientView(state, clientId);
    const events = eventsByWordbook(client.events);
    const now = this.now();
    return client.wordbooks
      .filter((book) => Boolean(book.deletedAt) === trash)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((book) => {
        const bookEvents = events.get(book.id) ?? [];
        return this.wordbookCard(state, client, book, bookEvents, now);
      });
  }); }
  async createMyWordbook(clientId: string, input: CreateMyWordbookInput): Promise<MyWordbookCard> { return await this.mutateClient(clientId, (state) => {
    const at = this.now().toISOString(); const client = this.client(state, clientId);
    const book: MyWordbook = { id: `my-${randomUUID()}`, title: input.title, description: input.description ?? "", ...(input.category ? { category: input.category } : {}), createdAt: at, updatedAt: at, words: toWordbookWords(input.words ?? [], at) };
    client.wordbooks.push(book); return this.wordbookCard(state, client, book);
  }); }
  async updateMyWordbook(clientId: string, id: string, input: UpdateMyWordbookInput): Promise<MyWordbookCard | null> { return await this.mutateClient(clientId, (state) => {
    const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt);
    if (!book) return null;
    if (Object.hasOwn(input, "category")) {
      if (input.category === null) delete book.category; else book.category = input.category;
    }
    if (input.reviewSchedule) book.reviewSchedule = clone(input.reviewSchedule);
    if (input.studyPreferences) book.studyPreferences = clone(input.studyPreferences);
    book.updatedAt = this.now().toISOString();
    return this.wordbookCard(state, client, book);
  }); }
  async getMyWordbook(clientId: string, id: string): Promise<MyWordbookCard | null> { return await this.read((state) => {
    const client = this.clientView(state, clientId);
    const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt);
    if (!book) return null;
    return this.wordbookCard(state, client, book);
  }); }
  async deleteMyWordbook(clientId: string, id: string): Promise<boolean> { return await this.mutateClient(clientId, (state) => { const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt); if (!book) return false; const at = this.now().toISOString(); book.deletedAt = at; book.updatedAt = at; client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== id); return true; }); }
  async restoreMyWordbook(clientId: string, id: string): Promise<MyWordbookCard | null> { return await this.mutateClient(clientId, (state) => { const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === id && item.deletedAt); if (!book) return null; book.deletedAt = undefined; book.updatedAt = this.now().toISOString(); return this.wordbookCard(state, client, book); }); }
  async listWords(clientId: string, id: string, status?: WordLearningStatus): Promise<LearningQueueItem[] | null> { return await this.read((state) => {
    const client = this.clientView(state, clientId); const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt); if (!book) return null;
    const states = this.bookStates(state, client, book);
    return book.words.map((word) => queueItem(word, studyStateOf(states, word.id))).filter((word) => !status || word.status === status);
  }); }
  async listWordPage(clientId: string, id: string, query: MyWordbookWordsQuery): Promise<MyWordbookWordsPage | null> { return await this.read((state) => {
    const client = this.clientView(state, clientId);
    const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt);
    if (!book) return null;
    const states = this.bookStates(state, client, book);
    const levelCounts: LevelCounts = { l0: 0, l1: 0, l2: 0, l3: 0, l4: 0 };
    const leveled = book.words.map((word) => {
      const wordState = studyStateOf(states, word.id);
      levelCounts[`l${wordState.level}` as keyof LevelCounts] += 1;
      return { word, state: wordState };
    });
    const normalized = query.q?.toLowerCase();
    const matching = leveled.filter(({ word, state: wordState }) => {
      if (query.level !== undefined && wordState.level !== query.level) return false;
      if (!normalized) return true;
      return [
        word.word,
        word.phonetic,
        word.zhMeaning,
        ...word.meanings.flatMap((meaning) => [meaning.pos, meaning.definition, meaning.example]),
      ].filter(Boolean).join(" ").toLowerCase().includes(normalized);
    });
    const total = matching.length;
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
    const page = Math.min(query.page, totalPages);
    const start = (page - 1) * query.pageSize;
    return {
      items: matching.slice(start, start + query.pageSize).map(({ word, state: wordState }) => queueItem(word, wordState)),
      total,
      page,
      pageSize: query.pageSize,
      totalPages,
      totalWordCount: book.words.length,
      levelCounts,
    };
  }); }
  async findPersonalWord(clientId: string, word: string): Promise<StudyWordEntry | null> { return await this.read((state) => {
    const normalized = normalizeWord(word);
    const books = this.clientView(state, clientId).wordbooks
      .filter((book) => !book.deletedAt)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    for (const book of books) {
      const found = book.words.find((entry) => entry.word === normalized);
      if (found && (found.meanings.length > 0 || Boolean(found.zhMeaning))) {
        const { id: _id, addedAt: _addedAt, ...entry } = found;
        return clone(entry);
      }
    }
    return null;
  }); }
  async addWordToMyWordbook(clientId: string, wordbookId: string, entry: StudyWordEntry): Promise<{ word: LearningQueueItem; created: boolean } | null> { return await this.mutateClientWordbook(clientId, wordbookId, [], (state) => {
    const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === wordbookId && !item.deletedAt); if (!book) return null;
    // Words are stored normalized; dedupe on an exact normalized match.
    const states = this.bookStates(state, client, book);
    const existing = book.words.find((word) => word.word === entry.word);
    if (existing) return { word: queueItem(existing, studyStateOf(states, existing.id)), created: false };
    const at = this.now().toISOString();
    const added: WordbookWord = { ...clone(entry), id: randomUUID(), addedAt: at };
    book.words.push(added); book.updatedAt = at;
    return { word: queueItem(added, studyStateOf(states, added.id)), created: true };
  }); }
  async purgeMyWordbook(clientId: string, id: string): Promise<boolean> { return await this.mutateClient(clientId, (state) => {
    const client = this.client(state, clientId); const index = client.wordbooks.findIndex((item) => item.id === id && item.deletedAt);
    if (index < 0) return false;
    client.wordbooks.splice(index, 1); client.events = client.events.filter((event) => event.wordbookId !== id); client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== id); return true;
  }); }
  async deleteCatalogUpload(clientId: string, id: string): Promise<boolean> { return await this.mutate((state) => {
    const index = state.catalog.findIndex((book) => book.id === id && book.ownerClientId === clientId);
    if (index < 0) return false;
    state.catalog.splice(index, 1);
    state.revisions = state.revisions.filter((revision) => revision.catalogId !== id);
    state.contributions = state.contributions.filter((contribution) => contribution.catalogId !== id);
    // Copies other clients made via "add" are independent snapshots and stay; only
    // the marketplace listing and every client's favorite reference to it are removed.
    for (const client of Object.values(state.clients)) client.favorites = client.favorites.filter((favorite) => favorite !== id);
    return true;
  }); }
  async updateWord(clientId: string, wordbookId: string, wordId: string, input: UpdateWordInput, rematched?: StudyWordEntry, options?: { lookupFailed?: boolean }): Promise<UpdateWordResult> { return await this.mutateClientWordbook(clientId, wordbookId, [wordId], (state) => {
    const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === wordbookId && !item.deletedAt); const target = book?.words.find((item) => item.id === wordId);
    if (!book || !target) return { kind: "not-found" };
    // A true rename must not carry the old word's dictionary data forward; when the
    // lookup is transiently down we refuse instead of guessing (non-renames proceed).
    if (input.word && input.word !== target.word && options?.lookupFailed) return { kind: "lookup-failed" };
    if (input.word && input.word !== target.word && book.words.some((item) => item.id !== wordId && item.word === input.word)) return { kind: "duplicate" };
    const oldCustomChinese = target.zhMeaningSource === "user";
    if (input.word && rematched) {
      target.word = rematched.word; target.phonetic = rematched.phonetic; target.audioUrl = rematched.audioUrl; target.meanings = clone(rematched.meanings); target.source = rematched.source;
      if (!oldCustomChinese) {
        if (rematched.zhMeaning) { target.zhMeaning = rematched.zhMeaning; target.zhMeaningSource = rematched.zhMeaningSource; }
        else { delete target.zhMeaning; delete target.zhMeaningSource; }
      }
    } else if (input.word) target.word = input.word;
    if (input.phonetic !== undefined) target.phonetic = input.phonetic;
    if (input.audioUrl !== undefined) { if (input.audioUrl) target.audioUrl = input.audioUrl; else delete target.audioUrl; }
    if (input.meanings !== undefined) target.meanings = clone(input.meanings);
    if (input.zhMeaning !== undefined) {
      if (input.zhMeaning) { target.zhMeaning = input.zhMeaning; target.zhMeaningSource = "user"; }
      else { delete target.zhMeaning; delete target.zhMeaningSource; }
    }
    book.updatedAt = this.now().toISOString();
    // A rename keeps the word id, so its replayed proficiency survives unchanged.
    const wordState = studyStateOf(this.bookStates(state, client, book), target.id);
    return { kind: "updated", word: studiedWord(target, wordState) };
  }); }
  async batchWords(clientId: string, wordbookId: string, input: BatchWordInput): Promise<BatchWordResult | null> { return await this.mutateClientWordbook(clientId, wordbookId, input.wordIds, (state) => {
    const client = this.client(state, clientId);
    const book = client.wordbooks.find((item) => item.id === wordbookId && !item.deletedAt);
    if (!book) return null;
    const succeededIds: string[] = [];
    const failed: BatchWordResult["failed"] = [];
    const requested = new Set(input.wordIds);
    const existingIds = new Set(book.words.filter((word) => requested.has(word.id)).map((word) => word.id));
    for (const wordId of input.wordIds) if (!existingIds.has(wordId)) failed.push({ wordId, code: "WORD_NOT_FOUND" });

    if (input.action === "delete") {
      book.words = book.words.filter((word) => {
        if (!existingIds.has(word.id)) return true;
        succeededIds.push(word.id);
        return false;
      });
      client.events = client.events.filter((event) => event.wordbookId !== wordbookId || !existingIds.has(event.wordId));
      if (succeededIds.length) client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== wordbookId);
    } else if (input.action === "mark-mastered") {
      const at = this.now().toISOString();
      for (const word of book.words) {
        if (!existingIds.has(word.id)) continue;
        client.events.push({
          kind: "mark", wordbookId, word: word.word, wordId: word.id,
          level: 4, id: randomUUID(), occurredAt: at,
        });
        succeededIds.push(word.id);
      }
    } else if (input.action === "restore-review") {
      const at = this.now().toISOString();
      const states = this.bookStates(state, client, book);
      for (const word of book.words) {
        if (!existingIds.has(word.id)) continue;
        const current = studyStateOf(states, word.id);
        if (current.suspended) {
          // `level` keeps the rung the word returns to, so older releases read a plain manual mark.
          const level: WordLevel = current.stability === undefined ? 0 : levelFromStability(current.stability);
          client.events.push({
            kind: "mark", wordbookId, word: word.word, wordId: word.id,
            level, restore: true, id: randomUUID(), occurredAt: at,
          });
        }
        succeededIds.push(word.id);
      }
      if (succeededIds.length) book.updatedAt = at;
    } else {
      for (const word of book.words) {
        if (!existingIds.has(word.id)) continue;
        const rematched = input.rematched?.[word.id];
        if (!rematched) {
          failed.push({ wordId: word.id, code: "DICTIONARY_UNAVAILABLE" });
          continue;
        }
        const customChinese = word.zhMeaningSource === "user";
        word.phonetic = rematched.phonetic;
        word.meanings = clone(rematched.meanings);
        word.source = rematched.source;
        if (rematched.audioUrl) word.audioUrl = rematched.audioUrl; else delete word.audioUrl;
        if (!customChinese) {
          if (rematched.zhMeaning) {
            word.zhMeaning = rematched.zhMeaning;
            word.zhMeaningSource = rematched.zhMeaningSource;
          } else {
            delete word.zhMeaning;
            delete word.zhMeaningSource;
          }
        }
        succeededIds.push(word.id);
      }
    }
    if (succeededIds.length) book.updatedAt = this.now().toISOString();
    return { action: input.action, succeededIds, failed };
  }); }
  async createImportDrafts(clientId: string, input: CreateImportDraftInput): Promise<ImportDraft[]> { return await this.mutateClientDrafts(clientId, [], (state) => {
    const client = this.client(state, clientId);
    const cutoff = this.now().getTime() - RETENTION_MS;
    client.drafts = client.drafts.filter((draft) => draft.status !== "committed" || Date.parse(draft.committedAt ?? draft.updatedAt) >= cutoff);
    if (input.targetWordbookId && !client.wordbooks.some((book) => book.id === input.targetWordbookId && !book.deletedAt)) return [];
    const seen = new Map<string, string>();
    const target = input.targetWordbookId ? client.wordbooks.find((book) => book.id === input.targetWordbookId && !book.deletedAt) : undefined;
    const entries = input.lines.map((line): ImportDraftEntry => {
      const normalized = normalizeWord(line.word);
      const entry: ImportDraftEntry = {
        id: randomUUID(), line: line.line, ...(normalized ? { word: normalized } : {}),
        ...(line.phonetic ? { phonetic: line.phonetic } : {}), ...(line.pos ? { pos: line.pos } : {}), ...(line.enDefinition ? { enDefinition: line.enDefinition } : {}),
        ...(line.zhMeaning ? { zhMeaning: line.zhMeaning } : {}), ...(line.example ? { example: line.example } : {}),
        ...(line.meanings !== undefined ? { meanings: clone(line.meanings) } : {}),
        status: "processing",
      };
      if (!isValidWordQuery(normalized)) { entry.status = "invalid"; entry.reason = line.sourceReason || "英文单词格式无效"; return entry; }
      const duplicateOf = seen.get(normalized);
      if (duplicateOf) { entry.status = "duplicate"; entry.conflictWith = duplicateOf; entry.reason = "本次导入中存在重复词条"; return entry; }
      seen.set(normalized, entry.id);
      const existing = target?.words.find((word) => word.word === normalized);
      if (existing) { entry.status = "conflict"; entry.conflictWith = existing.id; entry.reason = "词本中已存在该单词"; }
      return entry;
    });
    const groups: ImportDraftEntry[][] = []; let current: ImportDraftEntry[] = []; let valid = 0;
    for (const entry of entries) {
      const countable = entry.status === "processing" || entry.status === "conflict" || entry.status === "duplicate";
      if (countable && valid >= BATCH_SIZE) { groups.push(current); current = []; valid = 0; }
      current.push(entry); if (countable) valid += 1;
    }
    if (current.length || !groups.length) groups.push(current);
    const at = this.now().toISOString(); const groupId = `group-${randomUUID()}`;
    const drafts = groups.map((batch, index): ImportDraft => ({ id: `draft-${randomUUID()}`, groupId, title: input.title, description: input.description ?? "", ...(input.targetWordbookId ? { targetWordbookId: input.targetWordbookId } : {}), batchIndex: index + 1, totalBatches: groups.length, status: batch.some((entry) => entry.status === "processing" || entry.status === "conflict" || entry.status === "duplicate") ? "processing" : "pending", createdAt: at, updatedAt: at, entries: batch }));
    // Completed drafts are hidden from the learner and retained only as
    // best-effort history. Reclaim the oldest ones before rejecting a new
    // multi-batch import; unfinished recovery drafts are never evicted.
    const overflow = Math.max(0, client.drafts.length + drafts.length - this.limits.maxDraftsPerClient);
    if (overflow) {
      const removable = new Set(client.drafts
        .filter((draft) => draft.status === "committed")
        .sort((left, right) => (left.committedAt ?? left.updatedAt).localeCompare(right.committedAt ?? right.updatedAt))
        .slice(0, overflow)
        .map((draft) => draft.id));
      client.drafts = client.drafts.filter((draft) => !removable.has(draft.id));
    }
    client.drafts.push(...drafts); return clone(drafts);
  }); }
  async resolveImportDraftEntries(clientId: string, id: string, entries: ResolvedImportDraftEntry[]): Promise<ImportDraft | null> { return await this.mutateClientDrafts(clientId, [id], (state) => {
    const client = this.client(state, clientId); const draft = client.drafts.find((item) => item.id === id); if (!draft || draft.status === "committed") return null;
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (const entry of draft.entries) {
      const resolved = byId.get(entry.id); if (!resolved || (entry.status !== "processing" && entry.status !== "conflict" && entry.status !== "duplicate")) continue;
      if (resolved.entry) entry.entry = clone(resolved.entry);
      if (entry.status === "processing") {
        entry.status = resolved.status;
        if (resolved.reason) entry.reason = resolved.reason; else delete entry.reason;
      } else if (resolved.reason && !entry.reason) entry.reason = resolved.reason;
    }
    draft.status = draft.entries.some((entry) => entry.status === "processing" || ((entry.status === "conflict" || entry.status === "duplicate") && !entry.entry)) ? "processing" : "pending";
    draft.updatedAt = this.now().toISOString(); return clone(draft);
  }); }
  async listImportDrafts(clientId: string): Promise<ImportDraft[]> { return await this.read((state) => clone([...this.clientView(state, clientId).drafts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)))); }
  async listImportDraftTaskSummaries(clientId: string): Promise<ImportDraftTaskSummary[]> { return await this.read((state) => summarizeImportDraftTasks(this.clientView(state, clientId).drafts)); }
  async getImportDraft(clientId: string, id: string): Promise<ImportDraft | null> { return await this.read((state) => { const draft = this.clientView(state, clientId).drafts.find((item) => item.id === id); return draft ? clone(draft) : null; }); }
  async deleteImportDraft(clientId: string, id: string): Promise<boolean> { return await this.mutateClientDrafts(clientId, [], (state) => {
    const drafts = this.client(state, clientId).drafts; const index = drafts.findIndex((item) => item.id === id);
    if (index < 0) return false; drafts.splice(index, 1); return true;
  }); }
  async commitImportDraft(clientId: string, id: string, input: CommitImportDraftInput): Promise<MyWordbookCard | null> { return await this.mutateClientImport(clientId, id, (state) => {
    const client = this.client(state, clientId); const draft = client.drafts.find((item) => item.id === id); if (!draft) return null;
    const siblings = client.drafts.filter((item) => item.groupId === draft.groupId).sort((left, right) => left.batchIndex - right.batchIndex);
    if (siblings.length !== draft.totalBatches || siblings.some((item) => item.status === "processing")) return null;
    let book = draft.targetWordbookId ? client.wordbooks.find((item) => item.id === draft.targetWordbookId && !item.deletedAt) : undefined;
    const at = this.now().toISOString();
    if (!book) {
      if (draft.targetWordbookId) return null;
      book = { id: `my-${randomUUID()}`, title: draft.title, description: draft.description, createdAt: at, updatedAt: at, words: [] };
      client.wordbooks.push(book);
      for (const sibling of client.drafts) if (sibling.groupId === draft.groupId) sibling.targetWordbookId = book.id;
    }
    const mergeInto = (existing: WordbookWord, incoming: StudyWordEntry) => {
      if (incoming.zhMeaning && incoming.zhMeaning !== existing.zhMeaning) {
        existing.zhMeaning = existing.zhMeaning ? `${existing.zhMeaning}；${incoming.zhMeaning}` : incoming.zhMeaning;
        existing.zhMeaningSource = incoming.zhMeaningSource ?? existing.zhMeaningSource;
      }
      existing.meanings = sameMeanings(existing.meanings, incoming.meanings);
      if (!existing.phonetic) existing.phonetic = incoming.phonetic;
      if (!existing.audioUrl) existing.audioUrl = incoming.audioUrl;
    };
    if ((input.mode ?? "append") === "overwrite") {
      if (!draft.targetWordbookId || !book) return null;
      const previousByWord = new Map(book.words.map((word) => [word.word, word]));
      const replacement: WordbookWord[] = [];
      const replacementIndex = new Map<string, number>();
      for (const sibling of siblings) {
        for (const item of sibling.entries) {
          if (!item.word || !item.entry || (item.status !== "ready" && item.status !== "unmatched" && item.status !== "conflict" && item.status !== "duplicate")) continue;
          const resolution = input.resolutions?.[item.id] ?? (item.status === "duplicate" ? "keep" : "replace");
          item.resolution = resolution;
          if (resolution === "discard" || (item.status === "duplicate" && resolution === "keep")) continue;
          const accumulatedIndex = replacementIndex.get(item.word);
          const accumulated = accumulatedIndex === undefined ? undefined : replacement[accumulatedIndex];
          if (item.status === "duplicate" && resolution === "merge" && accumulated) {
            mergeInto(accumulated, item.entry);
            continue;
          }
          const previous = previousByWord.get(item.word);
          const next = { ...clone(item.entry), id: (previous ?? accumulated)?.id ?? randomUUID(), addedAt: (previous ?? accumulated)?.addedAt ?? at };
          if (accumulatedIndex === undefined) {
            replacementIndex.set(item.word, replacement.length);
            replacement.push(next);
          } else {
            replacement[accumulatedIndex] = next;
          }
        }
      }
      const liveIds = new Set(replacement.map((word) => word.id));
      book.words = replacement;
      client.events = client.events.filter((event) => event.wordbookId !== book!.id || liveIds.has(event.wordId));
      client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== book!.id);
      book.updatedAt = at;
      for (const sibling of siblings) {
        sibling.status = "committed";
        sibling.committedAt = at;
        sibling.updatedAt = at;
      }
    } else {
      const pendingSiblings = siblings.filter((sibling) => sibling.status !== "committed");
      for (const sibling of pendingSiblings) {
        for (const item of sibling.entries) {
          if (!item.word || !item.entry || (item.status !== "ready" && item.status !== "unmatched" && item.status !== "conflict" && item.status !== "duplicate")) continue;
          const existing = book.words.find((word) => word.word === item.word); const resolution = input.resolutions?.[item.id] ?? "keep";
          item.resolution = resolution;
          if (resolution === "discard" || (item.status === "duplicate" && resolution === "keep")) continue;
          if (!existing) { book.words.push({ ...clone(item.entry), id: randomUUID(), addedAt: at }); continue; }
          if (resolution === "replace") { Object.assign(existing, clone(item.entry)); }
          if (resolution === "merge") mergeInto(existing, item.entry);
        }
      }
      if (pendingSiblings.length) book.updatedAt = at;
      for (const sibling of pendingSiblings) {
        sibling.status = "committed";
        sibling.committedAt = at;
        sibling.updatedAt = at;
      }
    }
    return this.wordbookCard(state, client, book);
  }); }
  private studyRoundView(state: State, client: ClientData, round: StudyRound, detail = false): StudyRoundView {
    const { undo, ...persisted } = round;
    const book = client.wordbooks.find((item) => item.id === round.wordbookId && !item.deletedAt);
    const wordsById = new Map((book?.words ?? []).map((word) => [word.id, word]));
    const mistakes: StudyRoundView["mistakes"] = [];
    for (const [verdict, ids] of [["unknown", round.unknownWordIds], ["vague", round.vagueWordIds]] as const) {
      for (const wordId of ids) {
        const word = wordsById.get(wordId);
        if (!word || mistakes.some((item) => item.wordId === wordId)) continue;
        mistakes.push({ wordId, word: word.word, verdict, ...shortActivityMeaning(word) });
      }
    }
    const view = {
      ...clone(persisted),
      canUndo: Boolean(undo?.length && undo.at(-1)!.revisionAfter === round.revision),
      mistakes,
    };
    const currentWordId = round.queue[0]?.wordId;
    const currentWord = currentWordId ? wordsById.get(currentWordId) : undefined;
    if (!book || (!currentWord && !detail)) return { ...view, currentWord: null };
    const context = this.fsrsContextFor(state, client, book);
    // A detailed view carries every word of the round, not just the queued ones: a resumed window
    // needs answered words for its mistakes summary, and an undo on another device can put them
    // back in the queue.
    const queuedIds = detail
      ? new Set([...round.queue.map((task) => task.wordId), ...round.wordIds])
      : new Set(currentWord ? [currentWord.id] : []);
    // Bucket once: a detailed view replays every word of the round.
    const eventsByWord = new Map<string, LearningEvent[]>();
    for (const event of client.events) {
      if (event.wordbookId !== book.id || !queuedIds.has(event.wordId)) continue;
      const bucket = eventsByWord.get(event.wordId);
      if (bucket) bucket.push(event); else eventsByWord.set(event.wordId, [event]);
    }
    const now = this.now();
    const replay = (wordId: string) => replayFsrs(
      (eventsByWord.get(wordId) ?? []).sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt)),
      context,
    );
    let currentState: ReturnType<typeof replayFsrs> | undefined;
    const words: LearningQueueItem[] = [];
    const previews: Record<string, StudyReviewPreview> = {};
    for (const wordId of queuedIds) {
      const word = wordsById.get(wordId);
      if (!word) continue;
      const wordState = replay(wordId);
      if (wordId === currentWordId) currentState = wordState;
      words.push(queueItem(word, wordState));
      previews[wordId] = previewReview(wordState, { wordbookId: book.id, wordId }, now, context.timeZone);
    }
    return {
      ...view,
      currentWord: currentWord && currentState ? queueItem(currentWord, currentState) : null,
      ...(currentWord && currentState ? { preview: previews[currentWord.id] } : {}),
      ...(detail ? { words, previews } : {}),
    };
  }

  async startStudyRound(clientId: string, input: StartStudyRoundInput): Promise<{ round: StudyRoundView; resumed: boolean } | null> {
    return await this.mutateClient(clientId, async (state) => {
      const client = this.client(state, clientId);
      const book = client.wordbooks.find((item) => item.id === input.wordbookId && !item.deletedAt);
      if (!book) return null;
      const now = this.now();
      const nowMs = now.getTime();
      const expiresAt = new Date(nowMs + STUDY_ROUND_TTL_MS).toISOString();
      client.studyRounds = client.studyRounds
        .filter((round) => Date.parse(round.expiresAt) > nowMs && client.wordbooks.some((item) => item.id === round.wordbookId && !item.deletedAt))
        .slice(-MAX_STUDY_ROUNDS_PER_CLIENT + 1);
      const scope = input.scope ?? "standard";
      const fsrs = this.fsrsContextFor(state, client, book);
      const sameKind = client.studyRounds.filter((round) => round.wordbookId === book.id && round.mode === input.mode && !round.completedAt);
      // Words learned elsewhere since an unfinished round was dealt leave it before it is resumed.
      for (const round of sameKind) this.pruneStaleRoundWords(client, book, round, fsrs);
      const existing = client.studyRounds.find(
        (round) => round.wordbookId === book.id
          && round.mode === input.mode
          && round.scope === scope
          && !round.completedAt
          && round.queue.length > 0,
      );
      if (existing) {
        existing.updatedAt = now.toISOString();
        existing.expiresAt = expiresAt;
        return { round: this.studyRoundView(state, client, existing, true), resumed: true };
      }

      const preferences = preferencesOf(book);
      const modePreferences = preferences.modes[input.mode];
      const events = client.events.filter((event) => event.wordbookId === book.id);
      const schedule = reviewScheduleOf(book);
      const groupSize = roundGroupSize(preferences);
      // Another scope's unfinished new-word round (an ahead group kept overnight) still owns its queued
      // words: dealing them again would teach them twice. Reviews may overlap (FSRS rates a word once a
      // learning day), and the backlog lane is meant to include the standard round's backlog share.
      const excludeWordIds = new Set(input.mode === "new"
        ? sameKind.filter((round) => !round.completedAt).flatMap((round) => round.queue.map((task) => task.wordId))
        : []);
      const indexedWordIds = await this.selectStudyRoundWordIds({
        clientId,
        wordbookId: book.id,
        mode: input.mode,
        scope,
        now,
        preferences,
        schedule,
        events,
        fsrs,
        groupSize,
        words: book.words,
        excludeWordIds,
      });
      let wordIds: string[];
      if (indexedWordIds !== null) {
        wordIds = indexedWordIds;
      } else {
        const states = studyStates(events, fsrs);
        const today = learningDayOf(now.getTime(), fsrs.timeZone);
        const available = book.words.filter((word) => !excludeWordIds.has(word.id));
        let selected: WordbookWord[] = [];
        if (input.mode === "new") {
          const completedToday = book.words.filter((word) => studyStateOf(states, word.id).firstLearnedDay === today).length;
          const limit = scope === "ahead"
            ? Math.min(groupSize, Math.max(1, preferences.plan.newWords))
            : Math.min(groupSize, Math.max(0, preferences.plan.newWords - completedToday));
          selected = pickNewWords(
            available.filter((word) => studyStateOf(states, word.id).level === 0),
            shouldShuffleNewWords(preferences.plan.newWordOrder, book.words),
            limit,
          );
        } else if (scope === "ahead") {
          selected = available
            .filter((word) => {
              const wordState = studyStateOf(states, word.id);
              // A word already rated today would not move (one memory update per learning day).
              return wordState.level > 0 && !wordState.suspended && Boolean(wordState.nextReviewAt) && !isReviewDue(wordState, now)
                && wordState.lastReviewDay !== today;
            })
            .sort((left, right) => dueTimestamp(studyStateOf(states, left.id)) - dueTimestamp(studyStateOf(states, right.id)))
            .slice(0, groupSize);
        } else {
          const lanes: Record<StudyReviewLane, WordbookWord[]> = { protected: [], regular: [], backlog: [] };
          for (const word of available) {
            const lane = studyReviewLane(studyStateOf(states, word.id), now);
            if (lane) lanes[lane].push(word);
          }
          lanes.protected.sort((left, right) => {
            const a = studyStateOf(states, left.id);
            const b = studyStateOf(states, right.id);
            return Number(b.relearning) - Number(a.relearning) || dueTimestamp(a) - dueTimestamp(b);
          });
          lanes.regular.sort((left, right) => dueTimestamp(studyStateOf(states, left.id)) - dueTimestamp(studyStateOf(states, right.id)));
          lanes.backlog.sort((left, right) => dueTimestamp(studyStateOf(states, left.id)) - dueTimestamp(studyStateOf(states, right.id)));
          if (scope === "backlog") {
            selected = lanes.backlog.slice(0, groupSize);
          } else {
            const completed = completedReviewLanes(events, fsrs, today);
            const remainingBacklog = Math.max(0, preferences.plan.backlogReviews - completed.backlog.size);
            selected = [...lanes.protected, ...lanes.regular, ...lanes.backlog.slice(0, remainingBacklog)].slice(0, groupSize);
          }
        }
        wordIds = selected.map((word) => word.id);
      }

      const at = now.toISOString();
      const queue = buildRoundTasks(wordIds, modePreferences.exerciseTypes);
      const round: StudyRound = {
        id: randomUUID(),
        wordbookId: book.id,
        mode: input.mode,
        scope,
        meaningPreference: modePreferences.meaningPreference,
        exerciseTypes: clone(modePreferences.exerciseTypes),
        wordIds,
        queue,
        passedTaskKeys: [],
        completedWordIds: [],
        masteredWordIds: [],
        vagueWordIds: [],
        unknownWordIds: [],
        processedOperationIds: [],
        revision: 0,
        createdAt: at,
        updatedAt: at,
        expiresAt,
        ...(queue.length === 0 ? { completedAt: at } : {}),
      };
      client.studyRounds.push(round);
      return { round: this.studyRoundView(state, client, round, true), resumed: false };
    });
  }
  async getStudyRound(clientId: string, id: string): Promise<StudyRoundView | null> {
    return await this.read((state) => {
      const client = this.clientView(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id && Date.parse(item.expiresAt) > this.now().getTime());
      if (!round || !client.wordbooks.some((book) => book.id === round.wordbookId && !book.deletedAt)) return null;
      return this.studyRoundView(state, client, round, true);
    });
  }
  async getStudyRoundTaskOptions(
    clientId: string,
    id: string,
    taskId: string,
    meaningPreference?: MeaningPreference,
    wordId?: string,
  ): Promise<StudyRoundTaskOptions | null> {
    return await this.read((state) => {
      const client = this.clientView(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id && Date.parse(item.expiresAt) > this.now().getTime());
      // Any queued card can be prefetched. A retry card the client named but has not synced yet is
      // identified by its word; the options only depend on the word and the task id (for ordering).
      const task = round?.queue.find((item) => item.id === taskId)
        ?? (round && wordId && round.wordIds.includes(wordId) && round.exerciseTypes.includes("meaning-choice")
          ? { id: taskId, wordId, exercise: "meaning-choice" as const }
          : undefined);
      const book = round ? client.wordbooks.find((item) => item.id === round.wordbookId && !item.deletedAt) : undefined;
      const target = book?.words.find((word) => word.id === task?.wordId);
      if (!round || !task || task.id !== taskId || task.exercise !== "meaning-choice" || !book || !target) return null;

      const preferredLanguage = meaningPreference ?? round.meaningPreference;
      const zhHasPosPrefix = /^(?:n|v|vt|vi|a|adj|ad|adv|prep|conj|pron|num|art|int|interj|aux|abbr|pl)\.\s*/i;
      const asOption = (entry: StudyWordEntry, wordId: string): StudyChoiceOption | null => {
        const first = entry.meanings.find((meaning) => meaning.definition.trim()) ?? entry.meanings[0];
        const englishDefinition = first?.definition.trim();
        const chineseDefinition = entry.zhMeaning?.trim();
        const usingChinese = preferredLanguage === "zh" ? Boolean(chineseDefinition) : !englishDefinition;
        const definition = preferredLanguage === "zh"
          ? chineseDefinition || englishDefinition
          : englishDefinition || chineseDefinition;
        if (!definition) return null;
        const pos = usingChinese && zhHasPosPrefix.test(definition) ? "" : (first?.pos ?? "");
        return { wordId, word: entry.word, pos, definition };
      };
      const correct = asOption(target, target.id);
      if (!correct) return { taskId: task.id, wordId: target.id, options: [] };

      const targetRoots = stripAffixes(target.word);
      const targetBigrams = bigrams(target.word);
      const MAX_DISTRACTOR_POOL = 120;
      const MIN_LOCAL_POOL = 30;
      const targetPos = (target.meanings.find((meaning) => meaning.definition.trim()) ?? target.meanings[0])?.pos ?? "";
      const pool = new Map<string, { entry: StudyWordEntry; wordId: string; local: boolean }>();
      const addCandidate = (entry: StudyWordEntry, wordId: string, local: boolean) => {
        if (entry.word === target.word || pool.has(entry.word)) return;
        pool.set(entry.word, { entry, wordId, local });
      };

      if (book.words.length <= MAX_DISTRACTOR_POOL) {
        for (const candidate of book.words) addCandidate(candidate, candidate.id, true);
      } else {
        const targetWord = target.word;
        const targetLen = targetWord.length;
        const targetFirst = targetWord[0] ?? "";
        const longRoots = [...targetRoots].filter((root) => root.length >= 4);
        const prefixLen = Math.min(4, targetLen);
        const targetPrefixStrong = prefixLen >= 3 ? targetWord.slice(0, prefixLen) : "";
        const targetPrefix3 = targetLen >= 3 ? targetWord.slice(0, 3) : "";
        const targetPrefix2 = targetLen >= 2 ? targetWord.slice(0, 2) : "";
        const targetSuffixStrong = targetLen >= 4 ? targetWord.slice(-4) : "";
        const targetSuffix3 = targetLen >= 3 ? targetWord.slice(-3) : "";
        const targetSuffix2 = targetLen >= 2 ? targetWord.slice(-2) : "";

        // Partition candidates over the full book so early length-only matches cannot
        // fill the pool and crowd out look-alike words further down the list.
        const tierRootOrStrongAffix: typeof book.words = [];
        const tierTriAffix: typeof book.words = [];
        const tierBiAffix: typeof book.words = [];
        const tierFirstChar: typeof book.words = [];
        const tierLength: typeof book.words = [];

        for (const candidate of book.words) {
          const word = candidate.word;
          if (word === targetWord) continue;
          let matchesRoot = false;
          for (let index = 0; index < longRoots.length; index += 1) {
            if (word.includes(longRoots[index]!)) {
              matchesRoot = true;
              break;
            }
          }
          const matchesStrongAffix = (targetPrefixStrong && word.startsWith(targetPrefixStrong))
            || (targetSuffixStrong && word.endsWith(targetSuffixStrong));
          if (matchesRoot || matchesStrongAffix) {
            if (tierRootOrStrongAffix.length < MAX_DISTRACTOR_POOL) tierRootOrStrongAffix.push(candidate);
            continue;
          }
          if ((targetPrefix3 && word.startsWith(targetPrefix3)) || (targetSuffix3 && word.endsWith(targetSuffix3))) {
            if (tierTriAffix.length < MAX_DISTRACTOR_POOL) tierTriAffix.push(candidate);
            continue;
          }
          if ((targetPrefix2 && word.startsWith(targetPrefix2)) || (targetSuffix2 && word.endsWith(targetSuffix2))) {
            if (tierBiAffix.length < 60) tierBiAffix.push(candidate);
            continue;
          }
          if (targetFirst && word[0] === targetFirst) {
            if (tierFirstChar.length < 40) tierFirstChar.push(candidate);
            continue;
          }
          if (tierLength.length < 40 && Math.abs(word.length - targetLen) <= 2) {
            tierLength.push(candidate);
          }
        }

        for (const bucket of [tierRootOrStrongAffix, tierTriAffix, tierBiAffix, tierFirstChar, tierLength]) {
          for (const candidate of bucket) {
            addCandidate(candidate, candidate.id, true);
            if (pool.size >= MAX_DISTRACTOR_POOL) break;
          }
          if (pool.size >= MAX_DISTRACTOR_POOL) break;
        }
        if (pool.size < MAX_DISTRACTOR_POOL) {
          const stride = Math.max(1, Math.floor(book.words.length / MAX_DISTRACTOR_POOL));
          for (let index = 0; index < book.words.length && pool.size < MAX_DISTRACTOR_POOL; index += stride) {
            const candidate = book.words[index]!;
            addCandidate(candidate, candidate.id, true);
          }
        }
      }

      if (pool.size < MIN_LOCAL_POOL) {
        for (const candidateBook of client.wordbooks) {
          if (candidateBook.deletedAt || candidateBook.id === book.id) continue;
          for (const candidate of candidateBook.words) {
            addCandidate(candidate, candidate.id, false);
            if (pool.size >= MAX_DISTRACTOR_POOL) break;
          }
          if (pool.size >= MAX_DISTRACTOR_POOL) break;
        }
      }

      if (pool.size < MIN_LOCAL_POOL) {
        for (const catalogBook of state.catalog) {
          for (let index = 0; index < catalogBook.words.length && pool.size < MAX_DISTRACTOR_POOL; index += 1) {
            const candidate = catalogBook.words[index]!;
            if (targetPos && candidate.meanings[0]?.pos && candidate.meanings[0].pos !== targetPos) continue;
            addCandidate(candidate, `catalog-${catalogBook.id}-${index}`, false);
          }
          if (pool.size >= MAX_DISTRACTOR_POOL) break;
        }
        if (pool.size < MIN_LOCAL_POOL) {
          for (const catalogBook of state.catalog) {
            for (let index = 0; index < catalogBook.words.length && pool.size < MAX_DISTRACTOR_POOL; index += 1) {
              const candidate = catalogBook.words[index]!;
              addCandidate(candidate, `catalog-${catalogBook.id}-${index}`, false);
            }
            if (pool.size >= MAX_DISTRACTOR_POOL) break;
          }
        }
      }

      const definitions = new Set([correct.definition.trim().toLocaleLowerCase()]);
      const ranked = [...pool.values()]
        .map((candidate) => ({ candidate, option: asOption(candidate.entry, candidate.wordId) }))
        .filter((item): item is { candidate: { entry: StudyWordEntry; wordId: string; local: boolean }; option: StudyChoiceOption } => {
          if (!item.option) return false;
          const key = item.option.definition.trim().toLocaleLowerCase();
          if (definitions.has(key)) return false;
          definitions.add(key);
          return true;
        })
        .map((item) => ({
          ...item,
          score: lexicalSimilarityWithPrecomputed(target.word, targetRoots, targetBigrams, item.candidate.entry.word) + (item.candidate.local ? 4 : 0),
        }))
        .sort((left, right) => right.score - left.score || left.option.word.localeCompare(right.option.word))
        .slice(0, 3)
        .map((item) => item.option);
      const options = [correct, ...ranked].sort(
        (left, right) => stableHash(`${task.id}:${left.word}`) - stableHash(`${task.id}:${right.word}`),
      );
      return { taskId: task.id, wordId: target.id, options };
    });
  }
  async rotateStudyRound(clientId: string, id: string, revision: number): Promise<StudyRoundMutationResult> {
    return await this.mutateClient(clientId, (state) => {
      const client = this.client(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id);
      if (!round || round.completedAt || Date.parse(round.expiresAt) <= this.now().getTime() || round.queue.length === 0) return { kind: "not-found" };
      if (round.revision !== revision) return { kind: "conflict", round: this.studyRoundView(state, client, round) };
      const firstWordId = round.queue[0]!.wordId;
      const moved = round.queue.filter((task) => task.wordId === firstWordId);
      round.queue = [...round.queue.filter((task) => task.wordId !== firstWordId), ...moved];
      // Undo entries restore the queue as it was before each answer; after a reorder they no longer apply.
      delete round.undo;
      round.revision += 1;
      round.updatedAt = this.now().toISOString();
      round.expiresAt = new Date(this.now().getTime() + STUDY_ROUND_TTL_MS).toISOString();
      return { kind: "updated", round: this.studyRoundView(state, client, round) };
    });
  }
  async answerStudyRound(clientId: string, id: string, input: StudyRoundAnswerInput): Promise<StudyRoundMutationResult> {
    return await this.mutateClient(clientId, (state) => {
      const client = this.client(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id);
      const outcome = round ? this.applyRoundAnswer(state, client, round, input) : "not-found";
      if (outcome === "not-found" || !round) return { kind: "not-found" };
      return { kind: outcome, round: this.studyRoundView(state, client, round) };
    });
  }
  async undoStudyRound(clientId: string, id: string, revision: number): Promise<StudyRoundMutationResult> {
    return await this.mutateClient(clientId, (state) => {
      const client = this.client(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id);
      const outcome = round ? this.applyRoundUndo(client, round, revision) : "not-found";
      if (outcome === "not-found" || !round) return { kind: "not-found" };
      return { kind: outcome, round: this.studyRoundView(state, client, round) };
    });
  }
  /**
   * Apply queued answers/undos in order inside one write transaction. Each operation id is applied
   * at most once, so a client may resend a batch whose response it never received. Operations before
   * a conflict stay committed; `applied` tells the client how many of its operations are now durable.
   */
  async syncStudyRound(clientId: string, id: string, operations: StudyRoundSyncOperation[]): Promise<StudyRoundSyncResult> {
    return await this.mutateClient(clientId, (state): StudyRoundSyncResult => {
      const client = this.client(state, clientId);
      const round = client.studyRounds.find((item) => item.id === id);
      if (!round) return { kind: "not-found", applied: 0 };
      let applied = 0;
      this.skipEventCompaction = false;
      try {
        for (const operation of operations) {
          const outcome = operation.type === "answer"
            ? this.applyRoundAnswer(state, client, round, operation)
            : this.applyRoundUndo(client, round, operation.revision, operation.operationId);
          // A conflict hands the client a different queue: send every word and preview it may need.
          if (outcome === "not-found") {
            return applied ? { kind: "conflict", applied, round: this.studyRoundView(state, client, round, true) } : { kind: "not-found", applied };
          }
          if (outcome === "conflict") return { kind: "conflict", applied, round: this.studyRoundView(state, client, round, true) };
          applied += 1;
          // Compacting old history once per batch is enough: every op in it shares the same cutoff.
          this.skipEventCompaction = true;
        }
        return { kind: "updated", applied, round: this.studyRoundView(state, client, round) };
      } finally {
        this.skipEventCompaction = false;
      }
    });
  }
  private rememberRoundOperation(round: StudyRound, operationId: string): void {
    round.processedOperationIds.push(operationId);
    if (round.processedOperationIds.length > MAX_PROCESSED_ROUND_OPERATIONS) {
      round.processedOperationIds.splice(0, round.processedOperationIds.length - MAX_PROCESSED_ROUND_OPERATIONS);
    }
  }
  /**
   * Remove from an unfinished new-word round every word that is no longer new but was not learned by
   * this round (learned in another round, marked known, or dealt twice by an older release). Checks
   * only `onlyIfStale` first when given, so the answer hot path replays one word in the common case.
   * Returns whether the round changed (a new revision; its undo history no longer applies).
   */
  private pruneStaleRoundWords(client: ClientData, book: MyWordbook, round: StudyRound, fsrs: FsrsContext, onlyIfStale?: string[]): boolean {
    if (round.mode !== "new" || round.completedAt || round.queue.length === 0) return false;
    const learnedHere = new Set([...round.completedWordIds, ...round.masteredWordIds]);
    const candidates = new Set((onlyIfStale ?? round.queue.map((task) => task.wordId)).filter((id) => !learnedHere.has(id)));
    if (candidates.size === 0) return false;
    const levelAbove0 = (ids: ReadonlySet<string>) => {
      const states = studyStates(client.events.filter((event) => event.wordbookId === book.id && ids.has(event.wordId)), fsrs);
      return new Set([...ids].filter((id) => studyStateOf(states, id).level > 0));
    };
    let stale = levelAbove0(candidates);
    if (stale.size === 0) return false;
    if (onlyIfStale) {
      const rest = new Set(round.queue.map((task) => task.wordId).filter((id) => !learnedHere.has(id) && !stale.has(id)));
      if (rest.size) stale = new Set([...stale, ...levelAbove0(rest)]);
    }
    const now = this.now();
    round.queue = round.queue.filter((task) => !stale.has(task.wordId));
    round.wordIds = round.wordIds.filter((id) => !stale.has(id));
    delete round.undo;
    round.revision += 1;
    round.updatedAt = now.toISOString();
    if (round.queue.length === 0) round.completedAt = round.updatedAt;
    return true;
  }
  private applyRoundAnswer(state: State, client: ClientData, round: StudyRound, input: StudyRoundAnswerInput): "updated" | "not-found" | "conflict" {
    // A replayed operation is a no-op even after the round finished or the answer was undone.
    if (round.processedOperationIds.includes(input.operationId)) return "updated";
    if (round.completedAt || Date.parse(round.expiresAt) <= this.now().getTime()) return "not-found";
    if (round.revision !== input.revision || round.queue[0]?.id !== input.taskId) return "conflict";
    const task = round.queue[0]!;
    const responseMatches = input.response === "mastered" || (task.exercise === "self-rating"
      ? input.response === "know" || input.response === "vague" || input.response === "unknown"
      : input.response === "correct" || input.response === "incorrect");
    if (!responseMatches) return "conflict";
    const book = client.wordbooks.find((item) => item.id === round.wordbookId && !item.deletedAt);
    const target = book?.words.find((word) => word.id === task.wordId);
    if (!book || !target) return "not-found";
    // A queue dealt before the word was learned in another round must not rate it as new again (that
    // would rewrite its FSRS schedule): drop such words and hand the client the corrected queue.
    if (round.mode === "new" && this.pruneStaleRoundWords(client, book, round, this.fsrsContextFor(state, client, book), [target.id])) {
      return "conflict";
    }

    const previous: StudyRoundUndoEntry["previous"] = {
      queue: round.queue.map((item) => ({ ...item })),
      passedTaskKeys: [...round.passedTaskKeys],
      completedWordIds: [...round.completedWordIds],
      masteredWordIds: [...round.masteredWordIds],
      vagueWordIds: [...round.vagueWordIds],
      unknownWordIds: [...round.unknownWordIds],
      ...(round.completedAt ? { completedAt: round.completedAt } : {}),
    };
    const eventIds: string[] = [];
    const answeredAt = this.roundAnswerTime(client, round, book.id, target.id, input.elapsedMs);
    const append = (event: LearningEventInput) => { eventIds.push(this.appendLearningEvent(state, client, book, target, event, answeredAt).id); };

    const passed = input.response === "know" || input.response === "correct";
    if (input.response === "mastered") {
      // Marked as known: leaves automatic review until restored from word management.
      append({ kind: "mark", wordbookId: book.id, wordId: target.id, level: 4 });
      round.queue = round.queue.filter((queuedTask) => queuedTask.wordId !== target.id);
      for (const exercise of round.exerciseTypes) {
        const key = roundTaskKey({ wordId: target.id, exercise });
        if (!round.passedTaskKeys.includes(key)) round.passedTaskKeys.push(key);
      }
      if (!round.completedWordIds.includes(target.id)) round.completedWordIds.push(target.id);
      if (!round.masteredWordIds.includes(target.id)) round.masteredWordIds.push(target.id);
    } else {
      round.queue.shift();
    }
    if (input.response !== "mastered" && passed) {
      const key = roundTaskKey(task);
      if (!round.passedTaskKeys.includes(key)) round.passedTaskKeys.push(key);
    } else if (input.response !== "mastered") {
      const verdict = input.response === "vague" ? "vague" : "unknown";
      append(round.mode === "new"
        ? { kind: "new", wordbookId: book.id, wordId: target.id, verdict }
        : { kind: "flashcard", wordbookId: book.id, wordId: target.id, verdict });
      const collection = verdict === "vague" ? round.vagueWordIds : round.unknownWordIds;
      if (!collection.includes(target.id)) collection.push(target.id);
      // Re-test soon (after 3-5 other cards) instead of at the far end of the queue.
      const suggested = input.retryTaskId;
      const retryId = suggested && suggested !== task.id && !round.queue.some((queued) => queued.id === suggested)
        ? suggested
        : randomUUID();
      const retry = { ...task, id: retryId };
      round.queue.splice(Math.min(round.queue.length, retryOffset(retry.id)), 0, retry);
    }

    const completed = input.response !== "mastered" && round.exerciseTypes.every((exercise) =>
      round.passedTaskKeys.includes(roundTaskKey({ wordId: target.id, exercise })),
    );
    if (completed && !round.completedWordIds.includes(target.id)) {
      append(round.mode === "new"
        ? { kind: "new", wordbookId: book.id, wordId: target.id, verdict: "know" }
        : { kind: "flashcard", wordbookId: book.id, wordId: target.id, verdict: "know" });
      round.completedWordIds.push(target.id);
    }

    this.rememberRoundOperation(round, input.operationId);
    const now = this.now();
    round.revision += 1;
    round.updatedAt = now.toISOString();
    round.expiresAt = new Date(now.getTime() + STUDY_ROUND_TTL_MS).toISOString();
    if (round.queue.length === 0) round.completedAt = round.updatedAt;
    round.undo = [...(round.undo ?? []), { revisionAfter: round.revision, eventIds, previous }].slice(-MAX_ROUND_UNDO);
    return "updated";
  }
  private applyRoundUndo(client: ClientData, round: StudyRound, revision: number, operationId?: string): "updated" | "not-found" | "conflict" {
    if (operationId && round.processedOperationIds.includes(operationId)) return "updated";
    if (Date.parse(round.expiresAt) <= this.now().getTime()) return "not-found";
    const entry = round.undo?.at(-1);
    if (round.revision !== revision || !entry || entry.revisionAfter !== round.revision) return "conflict";
    // Reopening a finished round must not leave two active rounds of the same kind.
    if (round.completedAt && client.studyRounds.some((other) => other.id !== round.id && !other.completedAt
      && Date.parse(other.expiresAt) > this.now().getTime()
      && other.wordbookId === round.wordbookId && other.mode === round.mode && other.scope === round.scope)) {
      return "conflict";
    }
    const retracted = new Set(entry.eventIds);
    if (retracted.size) client.events = client.events.filter((event) => !retracted.has(event.id));
    round.queue = entry.previous.queue.map((task) => ({ ...task }));
    round.passedTaskKeys = [...entry.previous.passedTaskKeys];
    round.completedWordIds = [...entry.previous.completedWordIds];
    round.masteredWordIds = [...entry.previous.masteredWordIds];
    round.vagueWordIds = [...entry.previous.vagueWordIds];
    round.unknownWordIds = [...entry.previous.unknownWordIds];
    if (entry.previous.completedAt) round.completedAt = entry.previous.completedAt; else delete round.completedAt;
    if (operationId) this.rememberRoundOperation(round, operationId);
    const now = this.now();
    round.revision += 1;
    round.updatedAt = now.toISOString();
    round.expiresAt = new Date(now.getTime() + STUDY_ROUND_TTL_MS).toISOString();
    const rest = (round.undo ?? []).slice(0, -1);
    // The restored round equals the state right after the previous answer, so that entry stays undoable.
    if (rest.length) rest[rest.length - 1] = { ...rest[rest.length - 1]!, revisionAfter: round.revision };
    round.undo = rest;
    return "updated";
  }
  async recordEvent(clientId: string, input: LearningEventInput): Promise<LearningEvent | null> { return await this.mutateClient(clientId, (state) => {
    const client = this.client(state, clientId); const book = client.wordbooks.find((item) => item.id === input.wordbookId && !item.deletedAt);
    const target = input.wordId ? book?.words.find((word) => word.id === input.wordId) : book?.words.find((word) => word.word === input.word);
    if (!book || !target) return null;
    return this.appendLearningEvent(state, client, book, target, input);
  }); }
  async getDashboard(clientId: string, id: string): Promise<StudyDashboard | null> { return await this.read((state) => {
    const client = this.clientView(state, clientId); const book = client.wordbooks.find((item) => item.id === id && !item.deletedAt); if (!book) return null;
    const now = this.now(); const events = client.events.filter((event) => event.wordbookId === id);
    const fsrs = this.fsrsContextFor(state, client, book);
    const tz = fsrs.timeZone;
    const today = learningDayOf(now.getTime(), tz);
    const dayOf = (event: LearningEvent) => learningDayOf(Date.parse(event.occurredAt), tz);
    const activityEvents = events.filter((event) => event.kind !== "mark" || event.retainedState === undefined);
    // Manual marks are not study effort: excluded from calendar/streak/week and completed tallies,
    // but still surfaced in recentActivity. Internal retention checkpoints stay invisible.
    const studyEvents = activityEvents.filter((event) => event.kind !== "mark");
    const todayEvents = studyEvents.filter((event) => dayOf(event) === today);
    const replay = studyReplay(events, fsrs);
    const afterById = replay.eventLevels;
    const states = replay.states;
    const uniqueWords = (items: LearningEvent[], kind?: LearningEvent["kind"]) =>
      new Set(items.filter((event) => !kind || event.kind === kind).map((event) => event.wordId));
    // A new word counts on the learning day it first entered memory.
    const completedNew = book.words.filter((word) => studyStateOf(states, word.id).firstLearnedDay === today).length;
    const completedLanes = completedReviewLanes(events, fsrs, today);
    const completedReview = new Set([...completedLanes.protected, ...completedLanes.regular, ...completedLanes.backlog]).size;
    const completedDictation = uniqueWords(todayEvents.filter((event) => event.kind === "dictation" && event.correct)).size;
    const bookProgress = progressOfStates(book, states); const { levels } = bookProgress;
    const newAvailable = levels.l0; const dictationAvailable = levels.l1 + levels.l2 + levels.l3 + levels.l4;
    const reviewBreakdown = { protected: 0, regular: 0, backlog: 0, scheduled: 0 };
    let finalCheckDue = 0;
    for (const word of book.words) {
      const s = studyStateOf(states, word.id);
      const lane = studyReviewLane(s, now);
      if (lane) reviewBreakdown[lane] += 1;
      if (s.level === 3 && lane) finalCheckDue += 1;
    }
    const preferences = preferencesOf(book);
    const remainingBacklog = Math.max(0, preferences.plan.backlogReviews - completedLanes.backlog.size);
    reviewBreakdown.scheduled = reviewBreakdown.protected
      + reviewBreakdown.regular
      + Math.min(reviewBreakdown.backlog, remainingBacklog);
    const activeRounds = client.studyRounds
      .filter((round) => round.wordbookId === book.id && !round.completedAt && round.queue.length > 0 && Date.parse(round.expiresAt) > now.getTime())
      .map((round) => ({
        id: round.id,
        mode: round.mode,
        scope: round.scope,
        remainingWords: new Set(round.queue.map((task) => task.wordId)).size,
        updatedAt: round.updatedAt,
      }));
    const perDay = new Map<number, Set<string>>();
    for (const event of studyEvents) {
      const key = dayOf(event); const words = perDay.get(key) ?? new Set<string>();
      words.add(event.wordId); perDay.set(key, words);
    }
    const calendar = Array.from({ length: 7 }, (_, index) => { const dayIndex = today - 6 + index; const amount = perDay.get(dayIndex)?.size ?? 0; return { date: learningDayKey(dayIndex), count: amount, active: amount > 0 }; });
    let streak = 0; for (let offset = 0; offset < 365; offset += 1) { if (!(perDay.get(today - offset)?.size)) break; streak += 1; }
    const weekStart = today - 6;
    const weekEvents = studyEvents.filter((event) => dayOf(event) >= weekStart && dayOf(event) <= today);
    const weekNewIds = new Set(book.words.filter((word) => {
      const first = studyStateOf(states, word.id).firstLearnedDay;
      return first !== undefined && first >= weekStart && first <= today;
    }).map((word) => word.id));
    const weekReviewIds = uniqueWords(weekEvents, "flashcard"); const weekDictationIds = uniqueWords(weekEvents.filter((event) => event.kind === "dictation" && event.correct));
    const weekTotalIds = new Set([...weekNewIds, ...weekReviewIds, ...weekDictationIds]);
    const wordsById = new Map(book.words.map((word) => [word.id, word]));
    const wordsByText = new Map(book.words.map((word) => [word.word, word]));
    const reviewDueTotal = reviewBreakdown.protected + reviewBreakdown.regular + reviewBreakdown.backlog;
    const wordbook = card(book, events, bookProgress, reviewDueTotal);
    if (wordbook.studyPreferences) wordbook.studyPreferences = effectiveStudyPreferences(wordbook.studyPreferences);
    return {
      wordbook,
      todayPlan: {
        new: {
          target: Math.max(completedNew, Math.min(preferences.plan.newWords, completedNew + newAvailable)),
          completed: completedNew,
        },
        review: { target: completedReview + reviewBreakdown.scheduled, completed: completedReview },
        dictation: {
          target: Math.max(completedDictation, Math.min(preferences.plan.dictation, completedDictation + dictationAvailable)),
          completed: completedDictation,
        },
      },
      recentActivity: clone([...activityEvents].reverse().sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, 5))
        .map((event) => ({
          ...event,
          levelAfter: afterById.get(event.id) ?? 0 as WordLevel,
          ...shortActivityMeaning(wordsById.get(event.wordId) ?? wordsByText.get(event.word)),
        })),
      calendar,
      week: { newCount: weekNewIds.size, reviewCount: weekReviewIds.size, dictationCount: weekDictationIds.size, total: weekTotalIds.size },
      streakDays: streak,
      reviewBreakdown,
      activeRounds,
      finalCheckDue,
      updatedAt: book.updatedAt,
    };
  }); }

  async getAccountStudyProfile(clientId: string): Promise<AccountStudyProfile> { return await this.read((state) => {
    const client = this.clientView(state, clientId);
    const now = this.now();
    const days = 90 as const;
    const tz = this.fsrsContextFor(state, client).timeZone;
    const today = learningDayOf(now.getTime(), tz);
    const endDate = learningDayKey(today);
    const startDate = learningDayKey(today - (days - 1));
    const wordbooks = client.wordbooks;
    const eventsByBook = eventsByWordbook(client.events);
    const titles = new Map(wordbooks.map((book) => [book.id, book.title]));
    const eventLevels = new Map<string, WordLevel>();

    // Replay every known wordbook, including soft-deleted ones, so recent history
    // retains the same levelAfter semantics as the per-wordbook dashboard.
    for (const [wordbookId, events] of eventsByBook) {
      const book = wordbooks.find((item) => item.id === wordbookId);
      const replay = studyReplay(events, this.fsrsContextFor(state, client, book));
      for (const [eventId, level] of replay.eventLevels) eventLevels.set(eventId, level);
    }

    const liveWordbooks = wordbooks.filter((book) => !book.deletedAt);
    let wordCount = 0;
    let learnedWordCount = 0;
    for (const book of liveWordbooks) {
      const events = eventsByBook.get(book.id) ?? [];
      const progress = progressOfStates(book, this.bookStates(state, client, book, events));
      wordCount += book.words.length;
      learnedWordCount += book.words.length - progress.unstudied;
    }

    const perDay = new Map<number, Set<string>>();
    for (const event of client.events) {
      if (event.kind === "mark") continue;
      const date = learningDayOf(Date.parse(event.occurredAt), tz);
      if (date < today - (days - 1) || date > today) continue;
      const words = perDay.get(date) ?? new Set<string>();
      words.add(`${event.wordbookId}\u0000${event.wordId}`);
      perDay.set(date, words);
    }
    const activity = Array.from({ length: days }, (_, index) => {
      const dayIndex = today - (days - 1) + index;
      return { date: learningDayKey(dayIndex), count: perDay.get(dayIndex)?.size ?? 0 };
    });
    let longestStreak = 0;
    let run = 0;
    for (const entry of activity) {
      if (entry.count > 0) run += 1;
      else run = 0;
      longestStreak = Math.max(longestStreak, run);
    }
    let currentStreak = 0;
    let cursor = activity.length - 1;
    // A day with no activity today does not erase yesterday's ongoing streak.
    if (activity[cursor]?.count === 0) cursor -= 1;
    while (cursor >= 0 && activity[cursor]!.count > 0) {
      currentStreak += 1;
      cursor -= 1;
    }

    const recentActivity = [...client.events]
      .filter((event) => !(event.kind === "mark" && event.retainedState !== undefined))
      // Reverse first so equal-millisecond events retain newest-insertion-first
      // ordering, matching the selected-wordbook dashboard.
      .reverse()
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
      .slice(0, 8)
      .map((event) => {
        const common = {
          id: event.id,
          kind: event.kind,
          wordbookId: event.wordbookId,
          wordbookTitle: titles.get(event.wordbookId) ?? "已删除词书",
          word: event.word,
          occurredAt: event.occurredAt,
          levelAfter: eventLevels.get(event.id) ?? 0 as WordLevel,
        };
        if (event.kind === "new" || event.kind === "flashcard") {
          return event.verdict ? { ...common, verdict: event.verdict } : common;
        }
        if (event.kind === "dictation") return { ...common, correct: event.correct };
        return { ...common, level: event.level };
      });

    return {
      metrics: {
        wordbookCount: liveWordbooks.length,
        wordCount,
        learnedWordCount,
        currentStreak,
        longestStreak,
      },
      activityWindow: { startDate, endDate, days },
      activity,
      recentActivity,
    };
  }); }

  // --- Shared state plumbing ---
  private collaborationEnabled(state: State, catalog: CatalogWordbook): boolean {
    if (
      catalog.visibility !== "public"
      || !catalog.authorUserId
      || !catalog.ownerClientId
      || !catalog.sourceWordbookId
      || !state.users.some((user) => user.id === catalog.authorUserId)
    ) return false;
    const owner = state.clients[catalog.ownerClientId];
    return Boolean(owner?.wordbooks.some(
      (wordbook) => wordbook.id === catalog.sourceWordbookId && !wordbook.deletedAt,
    ));
  }

  private revisionSummary(revision: CatalogRevision | undefined): CatalogRevisionSummary | undefined {
    if (!revision) return undefined;
    return {
      id: revision.id,
      kind: revision.kind,
      message: revision.message,
      author: revision.author,
      ...(revision.committer ? { committer: revision.committer } : {}),
      createdAt: revision.createdAt,
      stats: clone(revision.stats),
      ...(revision.contributionId ? { contributionId: revision.contributionId } : {}),
      ...(revision.revertsRevisionId ? { revertsRevisionId: revision.revertsRevisionId } : {}),
    };
  }

  private catalogCard(state: State, book: CatalogWordbook, client: ClientData, clientId: string): CatalogCard {
    return buildCatalogCard(book, client, clientId, this.favoriteCount(state, book.id), {
      enabled: this.collaborationEnabled(state, book),
      openContributionCount: state.contributions.filter(
        (contribution) => contribution.catalogId === book.id && contribution.status === "open",
      ).length,
      latestRevision: this.revisionSummary(
        state.revisions.find((revision) => revision.id === book.headRevisionId),
      ),
      contributors: this.catalogContributors(state, book),
    });
  }

  private catalogContributors(state: State, book: CatalogWordbook): CatalogCard["contributors"] {
    type Acc = { username: string; userId?: string; mergedCount: number; publisher: boolean };
    const byKey = new Map<string, Acc>();
    const add = (key: string, username: string, userId: string | undefined, mergedDelta: number, publisher: boolean) => {
      const current = byKey.get(key);
      if (!current) {
        byKey.set(key, { username, userId, mergedCount: mergedDelta, publisher });
        return;
      }
      current.mergedCount += mergedDelta;
      if (publisher) current.publisher = true;
      if (userId && !current.userId) current.userId = userId;
    };
    if (book.authorUserId) add(book.authorUserId, book.author, book.authorUserId, 0, true);
    else if (book.author) add(`name:${book.author}`, book.author, undefined, 0, true);
    for (const contribution of state.contributions) {
      if (contribution.catalogId !== book.id || contribution.status !== "merged") continue;
      add(
        contribution.contributorUserId ?? `name:${contribution.contributor}`,
        contribution.contributor,
        contribution.contributorUserId,
        1,
        false,
      );
    }
    const users = new Map(state.users.map((user) => [user.id, user]));
    return [...byKey.values()]
      .sort((left, right) => Number(right.publisher) - Number(left.publisher)
        || right.mergedCount - left.mergedCount
        || left.username.localeCompare(right.username, "zh-CN"))
      .map(({ username, userId, mergedCount }) => ({
        username,
        avatarUrl: publicAvatarUrl(userId ? users.get(userId)?.avatarVersion : undefined),
        mergedCount,
      }));
  }

  private contributionPreview(
    state: State,
    clientId: string,
    userId: string,
    wordbookId: string,
  ): { kind: "ready"; preview: ContributionPreview } | { kind: "not-found" | "disabled" } {
    if (!state.users.some((user) => user.id === userId)) return { kind: "not-found" };
    const source = this.clientView(state, clientId).wordbooks.find(
      (wordbook) => wordbook.id === wordbookId && !wordbook.deletedAt,
    );
    if (!source?.sourceCatalogId) return { kind: "not-found" };
    const catalog = state.catalog.find((book) => book.id === source.sourceCatalogId);
    if (!catalog) return { kind: "not-found" };
    if (!this.collaborationEnabled(state, catalog)) return { kind: "disabled" };
    const revisions = state.revisions.filter((revision) => revision.catalogId === catalog.id);
    const knownBaseline = source.sourceRevisionId
      ? revisions.find((revision) => revision.id === source.sourceRevisionId)
      : undefined;
    const baseRevisionId = knownBaseline?.id ?? catalog.headRevisionId;
    const baseline = catalogAtRevision(revisions, baseRevisionId);
    if (!baseline) return { kind: "not-found" };
    const threeWay = threeWayContribution(baseline, toCatalogWords(source.words), catalog.words);
    return {
      kind: "ready",
      preview: {
        catalogId: catalog.id,
        catalogTitle: catalog.title,
        sourceWordbookId: source.id,
        baseRevisionId,
        headRevisionId: catalog.headRevisionId,
        expectedSourceUpdatedAt: source.updatedAt,
        expectedHeadRevisionId: catalog.headRevisionId,
        legacyBaseline: !knownBaseline,
        changes: threeWay.changes,
        stats: catalogDiffStats(threeWay.changes),
        overlaps: threeWay.overlaps,
      },
    };
  }

  private contributionView(
    catalog: CatalogWordbook,
    contribution: CatalogContribution,
    userId: string | undefined,
  ): CatalogContributionView {
    const owner = catalog.authorUserId === userId;
    const changes = meaningfulCatalogChanges(contribution.changes);
    const {
      sourceWordbookId: _sourceWordbookId,
      contributorUserId: _contributorUserId,
      handledByUserId: _handledByUserId,
      ...publicContribution
    } = contribution;
    return {
      ...clone(publicContribution),
      changes: clone(changes),
      stats: catalogDiffStats(changes),
      catalogTitle: catalog.title,
      canMerge: contribution.status === "open" && owner,
      canClose: contribution.status === "open"
        && (owner || contribution.contributorUserId === userId),
    };
  }

  private revisionView(
    state: State,
    catalog: CatalogWordbook,
    revision: CatalogRevision,
    userId: string | undefined,
  ): CatalogRevisionView {
    const changes = meaningfulCatalogChanges(revision.changes);
    const {
      authorUserId: _authorUserId,
      committerUserId: _committerUserId,
      ...publicRevision
    } = revision;
    return {
      ...clone(publicRevision),
      changes: clone(changes),
      stats: catalogDiffStats(changes),
      catalogTitle: catalog.title,
      canRevert: catalog.authorUserId === userId && this.collaborationEnabled(state, catalog),
    };
  }

  private sourceConflicts(
    source: MyWordbook,
    publicWords: StudyWordEntry[],
    changes: CatalogWordChange[],
  ): CatalogConflict[] {
    const publicByKey = new Map(publicWords.map((word) => [normalizeWord(word.word), word]));
    const sourceByKey = new Map(toCatalogWords(source.words).map((word) => [normalizeWord(word.word), word]));
    const conflicts: CatalogConflict[] = [];
    for (const change of changes) {
      const expected = publicByKey.get(change.key);
      const current = sourceByKey.get(change.key);
      if (sameCatalogWord(expected, current)) continue;
      conflicts.push({
        key: change.key,
        reason: "source-diverged",
        ...(expected ? { base: clone(expected) } : {}),
        ...(current ? { current: clone(current) } : {}),
        ...(change.kind === "delete" ? {} : { proposed: clone(change.after) }),
      });
    }
    return conflicts;
  }

  private applyChangesToSource(
    client: ClientData,
    source: MyWordbook,
    changes: CatalogWordChange[],
    at: string,
  ): void {
    let removedWord = false;
    for (const change of changes) {
      const index = source.words.findIndex((word) => normalizeWord(word.word) === change.key);
      if (change.kind === "delete") {
        if (index >= 0) {
          source.words.splice(index, 1);
          removedWord = true;
        }
      } else if (index >= 0) {
        const retained = source.words[index]!;
        source.words[index] = {
          ...clone(change.after),
          id: retained.id,
          addedAt: retained.addedAt,
        };
      } else {
        source.words.push({
          ...clone(change.after),
          id: randomUUID(),
          addedAt: at,
        });
      }
    }
    if (removedWord) {
      // Collaboration changes alter the current source snapshot, not the learner's
      // historical effort. Active rounds can reference removed words and must end,
      // while past events remain available to account history and export.
      client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== source.id);
    }
    source.updatedAt = at;
  }

  private revertPreview(state: State, catalog: CatalogWordbook, target: CatalogRevision): RevertPreview {
    const inverse = inverseRevisionAgainstHead(target, catalog.words);
    const owner = catalog.ownerClientId ? state.clients[catalog.ownerClientId] : undefined;
    const source = owner?.wordbooks.find(
      (wordbook) => wordbook.id === catalog.sourceWordbookId && !wordbook.deletedAt,
    );
    const sourceConflicts = source ? this.sourceConflicts(source, catalog.words, inverse.changes) : [];
    const conflicts = [...inverse.conflicts, ...sourceConflicts];
    return {
      catalogId: catalog.id,
      revisionId: target.id,
      headRevisionId: catalog.headRevisionId,
      changes: clone(inverse.changes),
      stats: catalogDiffStats(inverse.changes),
      conflicts,
      alreadyReverted: inverse.alreadyReverted && conflicts.length === 0,
    };
  }

  private paginate<T extends { id: string; createdAt: string }>(items: T[], query: CursorQuery): CursorPage<T> {
    const ordered = [...items].sort(
      (left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id),
    );
    let start = 0;
    if (query.cursor) {
      try {
        const decoded = JSON.parse(Buffer.from(query.cursor, "base64url").toString("utf8")) as { createdAt?: unknown; id?: unknown };
        if (typeof decoded.createdAt === "string" && typeof decoded.id === "string") {
          const index = ordered.findIndex(
            (item) => item.createdAt === decoded.createdAt && item.id === decoded.id,
          );
          if (index >= 0) start = index + 1;
        }
      } catch {
        start = 0;
      }
    }
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    const page = ordered.slice(start, start + limit);
    const last = page.at(-1);
    const nextCursor = last && start + page.length < ordered.length
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, id: last.id }), "utf8").toString("base64url")
      : undefined;
    return { items: clone(page), ...(nextCursor ? { nextCursor } : {}) };
  }

  /** Learning-day zone, legacy cutover, and legacy ladder used to replay one client's history. */
  protected fsrsContextFor(state: State, client: ClientData | undefined, book?: Pick<MyWordbook, "reviewSchedule">): FsrsContext {
    const cutover = state.fsrsCutoverAt ? Date.parse(state.fsrsCutoverAt) : Number.NaN;
    return {
      timeZone: resolveTimeZone(client?.studySettings?.timeZone),
      ...(Number.isFinite(cutover) ? { cutoverAt: cutover } : {}),
      legacySchedule: reviewScheduleOf(book ?? {}),
    };
  }
  private bookStates(state: State, client: ClientData, book: MyWordbook, events?: LearningEvent[]): Map<string, WordStudyState> {
    return studyStates(events ?? client.events.filter((event) => event.wordbookId === book.id), this.fsrsContextFor(state, client, book));
  }
  private wordbookCard(state: State, client: ClientData, book: MyWordbook, events?: LearningEvent[], now = this.now()): MyWordbookCard {
    const bookEvents = events ?? client.events.filter((event) => event.wordbookId === book.id);
    const states = this.bookStates(state, client, book, bookEvents);
    const result = card(book, bookEvents, progressOfStates(book, states), dueCountOfStates(book, states, now));
    if (result.studyPreferences) result.studyPreferences = effectiveStudyPreferences(result.studyPreferences);
    return result;
  }
  private client(state: State, id: string): ClientData {
    if (!Object.hasOwn(state.clients, id)) state.clients[id] = defaultClient();
    return state.clients[id]!;
  }
  /** Read-only view: never inserts a client record, so GETs cannot grow the persisted state. */
  private clientView(state: State, id: string): ClientData {
    return Object.hasOwn(state.clients, id) ? state.clients[id]! : defaultClient();
  }
  /**
   * When a queued answer really happened: now minus the client's reported age, but never before the
   * round started or the word's latest event (per-word history must stay chronological), never after now.
   */
  private roundAnswerTime(client: ClientData, round: StudyRound, wordbookId: string, wordId: string, elapsedMs?: number): Date {
    const now = this.now();
    if (!elapsedMs) return now;
    let floor = Date.parse(round.createdAt);
    for (const event of client.events) {
      if (event.wordId !== wordId || event.wordbookId !== wordbookId) continue;
      const at = Date.parse(event.occurredAt);
      if (at > floor) floor = at;
    }
    const at = Math.min(now.getTime(), Math.max(floor, now.getTime() - elapsedMs));
    return Number.isFinite(at) ? new Date(at) : now;
  }

  private appendLearningEvent(
    state: State,
    client: ClientData,
    book: MyWordbook,
    target: WordbookWord,
    input: LearningEventInput,
    occurredAt?: Date,
  ): LearningEvent {
    const now = this.now();
    const bookOf = (wordbookId: string) => client.wordbooks.find((candidate) => candidate.id === wordbookId);
    if (!this.skipEventCompaction) client.events = compactLearningEvents(
      client.events,
      now.getTime() - RETENTION_MS,
      (wordbookId) => reviewScheduleOf(bookOf(wordbookId) ?? {}),
      (bucket) => {
        const context = this.fsrsContextFor(state, client, bookOf(bucket[0]!.wordbookId));
        return { fsrs: retainedFsrsState(replayFsrs(bucket, context), context.timeZone) };
      },
    );
    const common = {
      wordbookId: book.id,
      word: target.word,
      wordId: target.id,
      id: randomUUID(),
      occurredAt: (occurredAt ?? now).toISOString(),
    };
    const event: LearningEvent = input.kind === "new"
      ? { ...common, kind: "new", ...(input.verdict ? { verdict: input.verdict } : {}) }
      : input.kind === "flashcard"
        ? { ...common, kind: "flashcard", verdict: input.verdict }
        : input.kind === "dictation"
          ? { ...common, kind: "dictation", correct: input.correct }
          : { ...common, kind: "mark", level: input.level };
    client.events.push(event);
    book.updatedAt = now.toISOString();
    return event;
  }
  private favoriteCount(state: State, catalogId: string): number {
    let total = 0;
    for (const client of Object.values(state.clients)) if (client.favorites.includes(catalogId)) total += 1;
    return total;
  }
  private recordAdoption(book: CatalogWordbook, clientId: string): void {
    const adopters = new Set(book.adopterClientIds ?? []);
    if (adopters.has(clientId)) return;
    adopters.add(clientId);
    book.adopterClientIds = [...adopters];
    book.uses = (book.legacyUses ?? 0) + adopters.size;
  }
  private upsertSeedSource(client: ClientData, id: string, title: string, description: string, words: StudyWordEntry[], at: string): MyWordbook {
    let source = client.wordbooks.find((book) => book.id === id);
    if (!source) {
      source = { id, title, description, createdAt: at, updatedAt: at, words: toWordbookWords(words, at) };
      client.wordbooks.push(source);
      return source;
    }
    const previousWordIds = new Set(source.words.map((word) => word.id));
    const existing = new Map(source.words.map((word) => [word.word, word]));
    source.title = title;
    source.description = description;
    source.deletedAt = undefined;
    source.words = words.map((word) => {
      const retained = existing.get(word.word);
      return retained ? { ...clone(word), id: retained.id, addedAt: retained.addedAt } : { ...clone(word), id: randomUUID(), addedAt: at };
    });
    const liveWordIds = new Set(source.words.map((word) => word.id));
    client.events = client.events.filter((event) => event.wordbookId !== source.id || liveWordIds.has(event.wordId));
    if ([...previousWordIds].some((wordId) => !liveWordIds.has(wordId))) {
      client.studyRounds = client.studyRounds.filter((round) => round.wordbookId !== source.id);
    }
    source.updatedAt = at;
    return source;
  }
  /** 12 hexadecimal characters = 48 bits; legacy 6–8 character codes remain importable. */
  private shareCode(state: State): string { let code = ""; do { code = randomUUID().replace(/-/g, "").slice(0, 24).toUpperCase(); } while (state.catalog.some((book) => book.shareCode === code)); return code; }
  /** Serialize implementation-specific operations with ordinary state reads/mutations. */
  protected async serialize<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.then(() => undefined, () => undefined);
    return await task;
  }
  private async read<T>(operation: (state: State) => T): Promise<T> { return await this.serialize(async () => {
    await this.refreshBeforeOperation();
    return operation(await this.state());
  }); }
  /**
   * Clone only the state reachable from one client's study hot paths.
   *
   * Study rounds append/rotate their own arrays and learning events append to
   * the client event list, while the selected wordbook's metadata is updated.
   * Keep immutable/unchanged payloads (especially word arrays, drafts, the
   * catalog, and other clients) shared so these frequent transitions do not
   * structuredClone the entire persisted world.
   */
  private scopedClientState(previous: State, clientId: string): State {
    const source = Object.hasOwn(previous.clients, clientId) ? previous.clients[clientId] : undefined;
    const client: ClientData = source ? {
      ...source,
      favorites: [...source.favorites],
      wordbooks: source.wordbooks.map((book) => ({ ...book })),
      events: [...source.events],
      // Import drafts are read-only for the study hot paths and can remain shared.
      drafts: source.drafts,
      studyRounds: source.studyRounds.map((round) => ({
        ...round,
        exerciseTypes: [...round.exerciseTypes],
        wordIds: [...round.wordIds],
        queue: round.queue.map((task) => ({ ...task })),
        passedTaskKeys: [...round.passedTaskKeys],
        completedWordIds: [...round.completedWordIds],
        masteredWordIds: [...round.masteredWordIds],
        vagueWordIds: [...round.vagueWordIds],
        unknownWordIds: [...round.unknownWordIds],
        processedOperationIds: [...round.processedOperationIds],
      })),
    } : defaultClient();
    return {
      ...previous,
      clients: { ...previous.clients, [clientId]: client },
    };
  }
  /** Clone one word array and only the entries an operation is allowed to mutate. */
  private async mutateClientWordbook<T>(
    clientId: string,
    wordbookId: string,
    mutableWordIds: Iterable<string>,
    operation: (state: State) => T | Promise<T>,
  ): Promise<T> {
    const ids = new Set(mutableWordIds);
    return await this.mutateClient(clientId, async (state) => {
      const book = state.clients[clientId]?.wordbooks.find((candidate) => candidate.id === wordbookId);
      if (book) book.words = book.words.map((word) => ids.has(word.id) ? clone(word) : word);
      return await operation(state);
    });
  }
  /** Clone the draft array and only draft objects an import operation may edit. */
  private async mutateClientDrafts<T>(
    clientId: string,
    mutableDraftIds: Iterable<string>,
    operation: (state: State) => T | Promise<T>,
  ): Promise<T> {
    const ids = new Set(mutableDraftIds);
    return await this.mutateClient(clientId, async (state) => {
      const client = state.clients[clientId]!;
      client.drafts = client.drafts.map((draft) => ids.has(draft.id) ? clone(draft) : draft);
      return await operation(state);
    });
  }
  /** Commit can edit every sibling draft and the target wordbook in one transaction. */
  private async mutateClientImport<T>(
    clientId: string,
    draftId: string,
    operation: (state: State) => T | Promise<T>,
  ): Promise<T> {
    return await this.mutateClient(clientId, async (state) => {
      const client = state.clients[clientId]!;
      const anchor = client.drafts.find((draft) => draft.id === draftId);
      const groupId = anchor?.groupId;
      client.drafts = client.drafts.map((draft) => groupId && draft.groupId === groupId ? clone(draft) : draft);
      const targetId = anchor?.targetWordbookId;
      const book = targetId ? client.wordbooks.find((candidate) => candidate.id === targetId) : undefined;
      if (book) book.words = book.words.map((word) => clone(word));
      return await operation(state);
    });
  }
  private async runMutation<T>(
    draftOf: (previous: State) => State,
    operation: (state: State) => T | Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      await this.refreshBeforeOperation();
      const previous = await this.state();
      const draft = draftOf(previous);
      const value = await operation(draft);
      this.enforceResourceLimits(previous, draft);
      try {
        await this.save(draft, previous);
      } catch (error) {
        if (attempt + 1 >= MAX_PERSISTENCE_RETRIES || !this.shouldRetryPersistenceError(error)) throw error;
        this.clearCachedState();
        continue;
      }
      this.statePromise = Promise.resolve(draft);
      return value;
    }
  }
  private async mutateClient<T>(clientId: string, operation: (state: State) => T | Promise<T>): Promise<T> {
    return await this.serialize(async () => await this.runMutation(
      (previous) => this.scopedClientState(previous, clientId),
      operation,
    ));
  }
  private async mutate<T>(operation: (state: State) => T): Promise<T> {
    return await this.serialize(async () => await this.runMutation(clone, operation));
  }
  private async state(): Promise<State> {
    if (!this.statePromise) {
      const loading = this.load();
      loading.catch(() => { if (this.statePromise === loading) this.statePromise = undefined; });
      this.statePromise = loading;
    }
    return await this.statePromise;
  }
  private enforceResourceLimits(previous: State, next: State): void {
    const clientIds = new Set([...Object.keys(previous.clients), ...Object.keys(next.clients)]);
    const usage = (state: State, clientId: string) => {
      const client = Object.hasOwn(state.clients, clientId) ? state.clients[clientId]! : defaultClient();
      return {
        wordbooks: client.wordbooks.length,
        words: client.wordbooks.reduce((total, book) => total + book.words.length, 0),
        drafts: client.drafts.length,
      };
    };
    for (const clientId of clientIds) {
      const before = usage(previous, clientId);
      const after = usage(next, clientId);
      if (after.wordbooks > this.limits.maxWordbooksPerClient && after.wordbooks > before.wordbooks) {
        throw new StudyResourceLimitError("wordbooks");
      }
      if (after.words > this.limits.maxWordsPerClient && after.words > before.words) {
        throw new StudyResourceLimitError("words");
      }
      if (after.drafts > this.limits.maxDraftsPerClient && after.drafts > before.drafts) {
        throw new StudyResourceLimitError("drafts");
      }
    }
  }
}
export class InMemoryStudyStore extends BaseStore {
  constructor(options: { now?: () => Date; limits?: StudyResourceLimits } = {}) { super(options.now, options.limits); }
  protected async load(): Promise<State> { return EMPTY(); }
  protected async save(_state: State, _previous?: State): Promise<void> {}
}
export class JsonFileStudyStore extends BaseStore {
  private readonly filePath: string;
  constructor(filePath: string, options: { now?: () => Date; limits?: StudyResourceLimits } = {}) { super(options.now, options.limits); this.filePath = resolve(filePath); }
  protected async load(): Promise<State> { try { return migrate(JSON.parse(await readFile(this.filePath, "utf8")) as unknown); } catch (error) { if (isJsonObject(error) && error.code === "ENOENT") return EMPTY(); throw error; } }
  protected async save(state: State, _previous?: State): Promise<void> { await mkdir(dirname(this.filePath), { recursive: true }); const temp = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`; try { await writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, "utf8"); await rename(temp, this.filePath); } catch (error) { await rm(temp, { force: true }).catch(() => undefined); throw error; } }
}
