import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { createAccountAvatar, decodeAccountAvatar } from "../account-avatar.js";
import { BaseStore, completedReviewLanes, effectiveStudyPreferences, type StudyResourceLimits, type StudyRoundSelectionContext } from "./store.js";
import { pickNewWords, shouldShuffleNewWords } from "./new-word-order.js";
import {
  clone,
  EMPTY,
  migrate,
  queueItem,
  reviewScheduleOf,
  shortActivityMeaning,
  type State,
} from "./ladder.js";
import {
  emptyStudyState,
  learningDayKey,
  learningDayOf,
  learningDayStart,
  progressFromLevels,
  resolveTimeZone,
  studyReplay,
  studyReviewLane,
  type FsrsContext,
  type StudyReviewLane,
  type WordStudyState,
} from "./fsrs.js";
import {
  createPrivateStateSchema,
  ensureFsrsProjection,
  loadPrivateClients,
  markFsrsProjectionCurrent,
  readFsrsProjectionGeneration,
  readFsrsCutover,
  migrateImportDraftEntriesIfNeeded,
  migratePrivateStateIfNeeded,
  STUDY_STATE_GENERATION_KEY,
  syncPrivateClients,
} from "./sqlite-private-state.js";
import type {
  AccountAvatar,
  AccountAvatarInput,
  AccountUser,
  CatalogContribution,
  CatalogRevision,
  CatalogWordbook,
  LearningEvent,
  LevelCounts,
  MyWordbook,
  MyWordbookCard,
  MyWordbookWordsPage,
  MyWordbookWordsQuery,
  StudyDashboard,
  StudyRound,
  StudyWordEntry,
  WordbookWord,
  WordLevel,
} from "./types.js";

type SqliteStoreOptions = {
  now?: () => Date;
  limits?: StudyResourceLimits;
  /** Existing JSON document imported exactly once when the new database is empty. */
  legacyJsonFile?: string;
};

type UserRow = {
  id: string;
  username: string;
  password_hash: string;
  client_id: string;
  role: "user" | "admin";
  created_at: string;
  avatar_version: string | null;
};
type AvatarRow = { mime_type: AccountAvatar["mimeType"]; data: Buffer; version: string; updated_at: string };
type JsonRow = { data_json: string };
type SessionUserRow = UserRow & { expires_at: string };
/** FSRS projection columns read by every study query. */
const FSRS_COLUMNS = `
  s.fsrs_level, s.fsrs_due, s.fsrs_interval_days, s.fsrs_stability, s.fsrs_difficulty,
  s.fsrs_reps, s.fsrs_lapses, s.fsrs_suspended, s.fsrs_relearning, s.fsrs_last_review_at,
  s.fsrs_first_learned_at, s.fsrs_level_reached_at
`;
type FsrsColumns = {
  last_studied_at: string | null;
  fsrs_level: WordLevel | null;
  fsrs_due: string | null;
  fsrs_interval_days: number | null;
  fsrs_stability: number | null;
  fsrs_difficulty: number | null;
  fsrs_reps: number | null;
  fsrs_lapses: number | null;
  fsrs_suspended: number | null;
  fsrs_relearning: number | null;
  fsrs_last_review_at: string | null;
  fsrs_first_learned_at: string | null;
  fsrs_level_reached_at: string | null;
};
type FsrsRow = FsrsColumns & { id: string };
type WordPageRow = FsrsColumns & {
  id: string;
  added_at: string;
  entry_json: string;
  override_json: string | null;
};
type ActiveRoundRow = {
  id: string;
  mode: StudyRound["mode"];
  scope: StudyRound["scope"];
  updated_at: string;
  remaining_words: number;
};


const LEGACY_IMPORT_KEY = "legacy_json_import_v1";
class StaleStudyStateError extends Error {
  constructor() {
    super("Study state changed before the transaction could commit");
    this.name = "StaleStudyStateError";
  }
}

function same(left: unknown, right: unknown): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

function keyed<T>(items: T[], key: (item: T) => string): Map<string, T> {
  return new Map(items.map((item) => [key(item), item]));
}

function userFromRow(row: UserRow): AccountUser {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    clientId: row.client_id,
    role: row.role,
    createdAt: row.created_at,
    ...(row.avatar_version ? { avatarVersion: row.avatar_version } : {}),
  };
}

function fsrsStateFromRow(row: FsrsColumns, timeZone: string): WordStudyState {
  const day = (value: string | null) => value ? learningDayOf(Date.parse(value), timeZone) : undefined;
  const lastReviewDay = day(row.fsrs_last_review_at);
  const firstLearnedDay = day(row.fsrs_first_learned_at);
  const dueDay = day(row.fsrs_due);
  return {
    level: row.fsrs_level ?? 0,
    recognitionStreak: 0,
    reviewIntervalDays: row.fsrs_interval_days ?? 0,
    easeFactor: 2.3,
    relearning: row.fsrs_relearning === 1,
    reps: row.fsrs_reps ?? 0,
    lapses: row.fsrs_lapses ?? 0,
    suspended: row.fsrs_suspended === 1,
    ...(row.fsrs_stability !== null ? { stability: row.fsrs_stability } : {}),
    ...(row.fsrs_difficulty !== null ? { difficulty: row.fsrs_difficulty } : {}),
    ...(lastReviewDay !== undefined ? { lastReviewDay } : {}),
    ...(firstLearnedDay !== undefined ? { firstLearnedDay } : {}),
    ...(dueDay !== undefined ? { dueDay } : {}),
    ...(row.fsrs_level_reached_at ? { levelReachedAt: row.fsrs_level_reached_at } : {}),
    ...(row.last_studied_at ? { lastStudiedAt: row.last_studied_at } : {}),
    ...(row.fsrs_due && row.fsrs_suspended !== 1 ? { nextReviewAt: row.fsrs_due } : {}),
  };
}

function stateDueTimestamp(state: WordStudyState): number {
  const value = state.nextReviewAt ?? state.lastStudiedAt;
  const parsed = value ? Date.parse(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Record-oriented SQLite persistence. BaseStore keeps the domain semantics and a
 * compatibility view in memory; private wordbooks, words, events, projections,
 * drafts, and round queues are independently addressable rows on disk.
 */
export class SqliteStudyStore extends BaseStore {
  private readonly databaseFile: string;
  private readonly legacyJsonFile?: string;
  private database?: Database.Database;
  private studyGeneration?: number;
  private initialized = false;

  constructor(databaseFile: string, options: SqliteStoreOptions = {}) {
    super(options.now, options.limits);
    this.databaseFile = resolve(databaseFile);
    this.legacyJsonFile = options.legacyJsonFile ? resolve(options.legacyJsonFile) : undefined;
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
    this.studyGeneration = undefined;
    this.initialized = false;
    this.clearCachedState();
  }

  private async ensureInitialized(): Promise<Database.Database> {
    const db = await this.open();
    if (!this.initialized) {
      await this.importLegacyJsonIfNeeded(db);
      migratePrivateStateIfNeeded(db);
      migrateImportDraftEntriesIfNeeded(db);
      // Runs before the first compatibility-view load, so no cached state can be stale here.
      ensureFsrsProjection(db, this.now());
      this.initialized = true;
    }
    return db;
  }

  async checkHealth(): Promise<void> {
    await this.serialize(async () => {
      const db = await this.ensureInitialized();
      // Readiness owns the one-time upgrade so traffic is not declared ready while
      // a legacy private-state document still needs a long write transaction.
      await this.refreshBeforeOperation();
      await this.warmCachedState();
      db.prepare("SELECT 1 AS ready").get();
      db.exec("BEGIN IMMEDIATE; ROLLBACK;");
    });
  }

  async backup(destinationFile: string): Promise<void> {
    const destination = resolve(destinationFile);
    await mkdir(dirname(destination), { recursive: true });
    if (this.database?.open) {
      await this.database.backup(destination);
      return;
    }
    // Snapshot without open(): that would add this release's columns to a database an older
    // release still serves. The backup must be a byte-level copy of what is there now.
    const db = new Database(this.databaseFile, { fileMustExist: true });
    try {
      db.pragma("busy_timeout = 5000");
      await db.backup(destination);
    } finally {
      db.close();
    }
  }

  /**
   * Logging in from a fresh browser merges an anonymous client that usually holds nothing. Decide
   * that with a few indexed SQL probes instead of deep-cloning the whole compatibility view.
   */
  override async mergeClients(fromClientId: string, intoClientId: string): Promise<void> {
    if (fromClientId === intoClientId) return;
    const nothingToMerge = await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const exists = (sql: string, ...params: unknown[]) => Boolean(db.prepare(sql).get(...params));
      const source = db.prepare("SELECT study_settings_json FROM clients WHERE client_id = ?").get(fromClientId) as
        { study_settings_json: string | null } | undefined;
      if (!source) return true;
      if (
        exists("SELECT 1 FROM wordbooks WHERE client_id = ? LIMIT 1", fromClientId)
        || exists("SELECT 1 FROM study_events WHERE client_id = ? LIMIT 1", fromClientId)
        || exists("SELECT 1 FROM import_drafts WHERE client_id = ? LIMIT 1", fromClientId)
        || exists("SELECT 1 FROM client_favorites WHERE client_id = ? LIMIT 1", fromClientId)
        || exists("SELECT 1 FROM study_rounds WHERE client_id = ? LIMIT 1", fromClientId)
      ) return false;
      // Same early exit as BaseStore: a source without any private data is left untouched.
      if (!source.study_settings_json) return true;
      // Settings-only source: the account keeps its own settings, so the merge would only move
      // catalog ownership/adoption; skip when there is none of that either.
      const target = db.prepare("SELECT study_settings_json FROM clients WHERE client_id = ?").get(intoClientId) as
        { study_settings_json: string | null } | undefined;
      return Boolean(target?.study_settings_json)
        && !exists("SELECT 1 FROM catalog WHERE owner_client_id = ? LIMIT 1", fromClientId)
        && !exists("SELECT 1 FROM catalog WHERE instr(data_json, ?) > 0 LIMIT 1", JSON.stringify(fromClientId));
    });
    if (nothingToMerge) return;
    await super.mergeClients(fromClientId, intoClientId);
  }

  override async getUserByUsername(username: string): Promise<AccountUser | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
               a.version AS avatar_version
        FROM users u
        LEFT JOIN user_avatars a ON a.user_id = u.id
        WHERE u.username = ? COLLATE NOCASE
      `).get(username) as UserRow | undefined;
      return row ? userFromRow(row) : null;
    });
  }

  override async getUserById(id: string): Promise<AccountUser | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
               a.version AS avatar_version
        FROM users u
        LEFT JOIN user_avatars a ON a.user_id = u.id
        WHERE u.id = ?
      `).get(id) as UserRow | undefined;
      return row ? userFromRow(row) : null;
    });
  }

  override async getUserByClientId(clientId: string): Promise<AccountUser | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
               a.version AS avatar_version
        FROM users u
        LEFT JOIN user_avatars a ON a.user_id = u.id
        WHERE u.client_id = ?
      `).get(clientId) as UserRow | undefined;
      return row ? userFromRow(row) : null;
    });
  }

  override async createSession(tokenHash: string, userId: string, expiresAt: string): Promise<void> {
    await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const nowIso = this.now().toISOString();
      const write = db.transaction(() => {
        db.prepare("DELETE FROM sessions WHERE token_hash = ? OR expires_at <= ?").run(tokenHash, nowIso);
        db.prepare(`
          INSERT INTO sessions(token_hash, user_id, expires_at, created_at)
          VALUES (?, ?, ?, ?)
        `).run(tokenHash, userId, expiresAt, nowIso);
      });
      write.immediate();
    });
  }

  override async getSession(tokenHash: string, now: Date): Promise<{ user: AccountUser; expiresAt: string } | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT s.expires_at,
               u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
               a.version AS avatar_version
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN user_avatars a ON a.user_id = u.id
        WHERE s.token_hash = ?
      `).get(tokenHash) as SessionUserRow | undefined;
      if (!row) return null;
      if (Date.parse(row.expires_at) <= now.getTime()) {
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
        return null;
      }
      return { user: userFromRow(row), expiresAt: row.expires_at };
    });
  }

  override async deleteSession(tokenHash: string): Promise<void> {
    await this.serialize(async () => {
      const db = await this.ensureInitialized();
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    });
  }

  override async updateUserPassword(
    userId: string,
    passwordHash: string,
    keepSessionTokenHash: string,
  ): Promise<AccountUser | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      let updated: UserRow | undefined;
      let nextGeneration = this.readStudyGeneration(db);
      const write = db.transaction(() => {
        const row = db.prepare(`
          SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
                 a.version AS avatar_version
          FROM users u
          LEFT JOIN user_avatars a ON a.user_id = u.id
          WHERE u.id = ?
        `).get(userId) as UserRow | undefined;
        if (!row) return;
        db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(passwordHash, userId);
        db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(userId, keepSessionTokenHash);
        nextGeneration = this.bumpStudyGeneration(db);
        updated = { ...row, password_hash: passwordHash };
      });
      write.immediate();
      if (!updated) return null;
      this.studyGeneration = nextGeneration;
      this.clearCachedState();
      return userFromRow(updated);
    });
  }

  /** Zone, legacy cutover, and legacy ladder used to interpret one client's FSRS projection. */
  private sqliteFsrsContext(db: Database.Database, clientId: string, book?: Pick<MyWordbook, "reviewSchedule">): FsrsContext {
    const row = db.prepare("SELECT study_settings_json FROM clients WHERE client_id = ?").get(clientId) as { study_settings_json: string | null } | undefined;
    let timeZone: unknown;
    try {
      timeZone = row?.study_settings_json ? (JSON.parse(row.study_settings_json) as { timeZone?: unknown }).timeZone : undefined;
    } catch {
      timeZone = undefined;
    }
    const cutover = readFsrsCutover(db);
    const cutoverAt = cutover ? Date.parse(cutover) : Number.NaN;
    return {
      timeZone: resolveTimeZone(timeZone),
      ...(Number.isFinite(cutoverAt) ? { cutoverAt } : {}),
      legacySchedule: reviewScheduleOf(book ?? {}),
    };
  }

  private readBookLevelCounts(db: Database.Database, clientId: string, wordbookId: string): {
    levelCounts: LevelCounts;
    totalWordCount: number;
  } {
    const totalWordCount = (db.prepare(`
      SELECT COUNT(*) AS count
      FROM wordbook_words
      WHERE client_id = ? AND wordbook_id = ? AND deleted_at IS NULL
    `).get(clientId, wordbookId) as { count: number }).count;
    const levelCounts: LevelCounts = { l0: totalWordCount, l1: 0, l2: 0, l3: 0, l4: 0 };
    if (totalWordCount > 0) {
      const studiedRows = db.prepare(`
        SELECT s.fsrs_level AS level, COUNT(*) AS count
        FROM study_states s
        JOIN wordbook_words w
          ON w.client_id = s.client_id
          AND w.wordbook_id = s.wordbook_id
          AND w.id = s.wordbook_word_id
          AND w.deleted_at IS NULL
        WHERE s.client_id = ? AND s.wordbook_id = ? AND s.fsrs_level > 0
        GROUP BY s.fsrs_level
      `).all(clientId, wordbookId) as Array<{ level: WordLevel; count: number }>;
      let studied = 0;
      for (const row of studiedRows) {
        levelCounts[`l${row.level}` as keyof LevelCounts] = row.count;
        studied += row.count;
      }
      levelCounts.l0 = Math.max(0, totalWordCount - studied);
    }
    return { levelCounts, totalWordCount };
  }

  override async listWordPage(
    clientId: string,
    id: string,
    query: MyWordbookWordsQuery,
  ): Promise<MyWordbookWordsPage | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const exists = db.prepare(
        "SELECT 1 FROM wordbooks WHERE client_id = ? AND id = ? AND deleted_at IS NULL",
      ).get(clientId, id);
      if (!exists) return null;

      const { levelCounts, totalWordCount } = this.readBookLevelCounts(db, clientId, id);
      const timeZone = this.sqliteFsrsContext(db, clientId).timeZone;

      const toWordAndState = (row: WordPageRow) => {
        const entry = JSON.parse(row.override_json ?? row.entry_json) as StudyWordEntry;
        const word: WordbookWord = { ...entry, id: row.id, addedAt: row.added_at };
        const state: WordStudyState = row.fsrs_level === null ? emptyStudyState() : fsrsStateFromRow(row, timeZone);
        return { word, state };
      };

      const normalized = query.q?.toLowerCase();
      const levelFilterSql = query.level !== undefined ? " AND COALESCE(s.fsrs_level, 0) = ?" : "";
      const baseFrom = `
        SELECT w.id, w.added_at, e.data_json AS entry_json, w.override_json, s.last_studied_at, ${FSRS_COLUMNS}
        FROM wordbook_words w
        JOIN dictionary_entries e ON e.id = w.entry_id
        LEFT JOIN study_states s
          ON s.client_id = w.client_id
          AND s.wordbook_id = w.wordbook_id
          AND s.wordbook_word_id = w.id
        WHERE w.client_id = ? AND w.wordbook_id = ? AND w.deleted_at IS NULL
        ${levelFilterSql}
      `;

      if (!normalized) {
        const total = query.level !== undefined
          ? levelCounts[`l${query.level}` as keyof LevelCounts]
          : totalWordCount;
        const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
        const page = Math.min(query.page, totalPages);
        const offset = (page - 1) * query.pageSize;
        const params: unknown[] = query.level !== undefined
          ? [clientId, id, query.level, query.pageSize, offset]
          : [clientId, id, query.pageSize, offset];
        const rows = db.prepare(`${baseFrom} ORDER BY w.position LIMIT ? OFFSET ?`).all(...params) as WordPageRow[];
        return {
          items: rows.map((row) => {
            const { word, state } = toWordAndState(row);
            return queueItem(word, state);
          }),
          total,
          page,
          pageSize: query.pageSize,
          totalPages,
          totalWordCount,
          levelCounts,
        };
      }

      const params: unknown[] = query.level !== undefined ? [clientId, id, query.level] : [clientId, id];
      let prefilterSql = "";
      if (!normalized.includes(" ") && !normalized.includes('"') && !normalized.includes("\\")) {
        const isAscii = /^[\x20-\x7e]+$/.test(normalized);
        if (isAscii) {
          const escaped = normalized.replace(/[\\%_]/g, "\\$&");
          prefilterSql = " AND (w.normalized_word LIKE ? ESCAPE '\\' OR COALESCE(w.override_json, e.data_json) LIKE ? ESCAPE '\\')";
          params.push(`%${escaped}%`, `%${escaped}%`);
        } else {
          prefilterSql = " AND instr(COALESCE(w.override_json, e.data_json), ?) > 0";
          params.push(normalized);
        }
      }
      const rows = db.prepare(`${baseFrom}${prefilterSql} ORDER BY w.position`).all(...params) as WordPageRow[];
      const matching = rows
        .map(toWordAndState)
        .filter(({ word }) => [
          word.word,
          word.phonetic,
          word.zhMeaning,
          ...word.meanings.flatMap((meaning) => [meaning.pos, meaning.definition, meaning.example]),
        ].filter(Boolean).join(" ").toLowerCase().includes(normalized));
      const total = matching.length;
      const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
      const page = Math.min(query.page, totalPages);
      const start = (page - 1) * query.pageSize;
      return {
        items: matching.slice(start, start + query.pageSize).map(({ word, state }) => queueItem(word, state)),
        total,
        page,
        pageSize: query.pageSize,
        totalPages,
        totalWordCount,
        levelCounts,
      };
    });
  }

  override async getDashboard(clientId: string, id: string): Promise<StudyDashboard | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const bookRow = db.prepare(
        "SELECT data_json FROM wordbooks WHERE client_id = ? AND id = ? AND deleted_at IS NULL",
      ).get(clientId, id) as { data_json: string } | undefined;
      if (!bookRow) return null;

      const bookMeta = JSON.parse(bookRow.data_json) as Omit<MyWordbook, "words">;
      const now = this.now();
      const nowIso = now.toISOString();
      const context = this.sqliteFsrsContext(db, clientId, bookMeta);
      const tz = context.timeZone;
      const today = learningDayOf(now.getTime(), tz);
      const dayStartIso = (dayIndex: number) => new Date(learningDayStart(dayIndex, tz)).toISOString();
      const todayStartIso = dayStartIso(today);
      const tomorrowStartIso = dayStartIso(today + 1);
      const weekStartIso = dayStartIso(today - 6);
      const schedule = reviewScheduleOf(bookMeta);
      const preferences = effectiveStudyPreferences(bookMeta.studyPreferences);

      const { levelCounts: levels, totalWordCount: wordCount } = this.readBookLevelCounts(db, clientId, id);
      const bookProgress = progressFromLevels(levels, wordCount);

      const dueRows = db.prepare(`
        SELECT s.wordbook_word_id AS id, s.last_studied_at, ${FSRS_COLUMNS}
        FROM study_states s
        JOIN wordbook_words w
          ON w.client_id = s.client_id
          AND w.wordbook_id = s.wordbook_id
          AND w.id = s.wordbook_word_id
          AND w.deleted_at IS NULL
        WHERE s.client_id = ?
          AND s.wordbook_id = ?
          AND COALESCE(s.fsrs_suspended, 0) = 0
          AND s.fsrs_level > 0
          AND s.fsrs_due <= ?
      `).all(clientId, id, nowIso) as FsrsRow[];
      const reviewBreakdown = { protected: 0, regular: 0, backlog: 0, scheduled: 0 };
      let finalCheckDue = 0;
      for (const row of dueRows) {
        const state = fsrsStateFromRow(row, tz);
        const lane = studyReviewLane(state, now);
        if (lane) reviewBreakdown[lane] += 1;
        if (state.level === 3 && lane) finalCheckDue += 1;
      }

      const activeRounds = (db.prepare(`
        SELECT r.id, r.mode, r.scope, r.updated_at,
               COUNT(DISTINCT t.wordbook_word_id) AS remaining_words
        FROM study_rounds r
        JOIN study_round_tasks t
          ON t.client_id = r.client_id
          AND t.round_id = r.id
        WHERE r.client_id = ?
          AND r.wordbook_id = ?
          AND r.completed_at IS NULL
          AND r.expires_at > ?
        GROUP BY r.id, r.position
        HAVING remaining_words > 0
        ORDER BY r.position
      `).all(clientId, id, nowIso) as ActiveRoundRow[]).map((row) => ({
        id: row.id,
        mode: row.mode,
        scope: row.scope,
        remainingWords: row.remaining_words,
        updatedAt: row.updated_at,
      }));

      // Learning days are computed in JS from the learner's zone, never from SQLite's or the
      // container's local time. Quarter-hour buckets are exact: every real zone offset is a
      // multiple of 15 minutes, so a bucket never straddles a 04:00 boundary.
      const streakCutoffIso = dayStartIso(today - 366);
      const activeDays = new Set<number>();
      for (const row of db.prepare(`
        SELECT DISTINCT CAST(strftime('%s', occurred_at) AS INTEGER) / 900 AS bucket
        FROM study_events
        WHERE client_id = ? AND wordbook_id = ? AND kind <> 'mark' AND occurred_at >= ?
      `).all(clientId, id, streakCutoffIso) as Array<{ bucket: number | null }>) {
        if (row.bucket !== null) activeDays.add(learningDayOf(row.bucket * 900_000, tz));
      }

      type WeekEventRow = { wordbook_word_id: string; kind: LearningEvent["kind"]; occurred_at: string; verdict: string | null; correct: number | null };
      const weekRows = db.prepare(`
        SELECT wordbook_word_id, kind, occurred_at,
               json_extract(data_json, '$.verdict') AS verdict,
               json_extract(data_json, '$.correct') AS correct
        FROM study_events
        WHERE client_id = ? AND wordbook_id = ? AND kind <> 'mark'
          AND occurred_at >= ? AND occurred_at < ?
        ORDER BY sequence
      `).all(clientId, id, weekStartIso, tomorrowStartIso) as WeekEventRow[];
      const perDay = new Map<number, Set<string>>();
      const weekReviewIds = new Set<string>();
      const weekDictationIds = new Set<string>();
      const todayDictationIds = new Set<string>();
      const todayFlashcardKnowWordIds = new Set<string>();
      for (const row of weekRows) {
        const eventDay = learningDayOf(Date.parse(row.occurred_at), tz);
        const words = perDay.get(eventDay) ?? new Set<string>();
        words.add(row.wordbook_word_id);
        perDay.set(eventDay, words);
        if (row.kind === "flashcard") {
          weekReviewIds.add(row.wordbook_word_id);
          if (eventDay === today && row.verdict === "know") todayFlashcardKnowWordIds.add(row.wordbook_word_id);
        } else if (row.kind === "dictation" && row.correct) {
          weekDictationIds.add(row.wordbook_word_id);
          if (eventDay === today) todayDictationIds.add(row.wordbook_word_id);
        }
      }
      const calendar = Array.from({ length: 7 }, (_, index) => {
        const dayIndex = today - 6 + index;
        const amount = perDay.get(dayIndex)?.size ?? 0;
        return { date: learningDayKey(dayIndex), count: amount, active: amount > 0 };
      });
      let streak = 0;
      for (let offset = 0; offset < 365; offset += 1) {
        if (!activeDays.has(today - offset)) break;
        streak += 1;
      }

      // New words count on the learning day they first entered memory.
      const firstLearnedRows = db.prepare(`
        SELECT s.wordbook_word_id AS id, s.fsrs_first_learned_at AS at
        FROM study_states s
        JOIN wordbook_words w
          ON w.client_id = s.client_id
          AND w.wordbook_id = s.wordbook_id
          AND w.id = s.wordbook_word_id
          AND w.deleted_at IS NULL
        WHERE s.client_id = ? AND s.wordbook_id = ?
          AND s.fsrs_first_learned_at >= ? AND s.fsrs_first_learned_at < ?
      `).all(clientId, id, weekStartIso, tomorrowStartIso) as Array<{ id: string; at: string }>;
      const weekNewIds = new Set(firstLearnedRows.map((row) => row.id));
      const completedNew = firstLearnedRows.filter((row) => row.at >= todayStartIso).length;

      const recentEvents = (db.prepare(`
        SELECT data_json
        FROM study_events
        WHERE client_id = ? AND wordbook_id = ?
          AND NOT (kind = 'mark' AND json_extract(data_json, '$.retainedState') IS NOT NULL)
        ORDER BY occurred_at DESC, sequence DESC
        LIMIT 5
      `).all(clientId, id) as JsonRow[]).map((row) => JSON.parse(row.data_json) as LearningEvent);

      // Replay only the words whose history the summary needs: today's reviewed words (to know
      // which lane they started the day in) and the five most recent activity rows.
      const replayWordIds = new Set<string>([...todayFlashcardKnowWordIds, ...recentEvents.map((event) => event.wordId)]);
      const replayEvents: LearningEvent[] = [];
      if (replayWordIds.size > 0) {
        const rows = replayWordIds.size > 64
          ? db.prepare(`
              SELECT wordbook_word_id, data_json FROM study_events
              WHERE client_id = ? AND wordbook_id = ?
              ORDER BY occurred_at, sequence
            `).all(clientId, id) as Array<{ wordbook_word_id: string; data_json: string }>
          : (() => {
            const ids = [...replayWordIds];
            return db.prepare(`
              SELECT wordbook_word_id, data_json FROM study_events
              WHERE client_id = ? AND wordbook_id = ? AND wordbook_word_id IN (${ids.map(() => "?").join(", ")})
              ORDER BY occurred_at, sequence
            `).all(clientId, id, ...ids) as Array<{ wordbook_word_id: string; data_json: string }>;
          })();
        for (const row of rows) if (replayWordIds.has(row.wordbook_word_id)) replayEvents.push(JSON.parse(row.data_json) as LearningEvent);
      }
      const afterById = studyReplay(replayEvents, context).eventLevels;
      const completedLanes = completedReviewLanes(
        replayEvents.filter((event) => todayFlashcardKnowWordIds.has(event.wordId)),
        context,
        today,
      );

      const completedReview = new Set([
        ...completedLanes.protected,
        ...completedLanes.regular,
        ...completedLanes.backlog,
      ]).size;
      const completedDictation = todayDictationIds.size;

      const remainingBacklog = Math.max(0, preferences.plan.backlogReviews - completedLanes.backlog.size);
      reviewBreakdown.scheduled = reviewBreakdown.protected
        + reviewBreakdown.regular
        + Math.min(reviewBreakdown.backlog, remainingBacklog);

      const newAvailable = levels.l0;
      const dictationAvailable = levels.l1 + levels.l2 + levels.l3 + levels.l4;
      const weekTotalIds = new Set([...weekNewIds, ...weekReviewIds, ...weekDictationIds]);

      const { deletedAt: _deletedAt, ...cardRest } = bookMeta;
      const reviewDueTotal = reviewBreakdown.protected + reviewBreakdown.regular + reviewBreakdown.backlog;
      const wordbookCard: MyWordbookCard = {
        ...clone(cardRest),
        reviewSchedule: schedule,
        wordCount,
        progress: bookProgress,
        reviewDueCount: reviewDueTotal,
        ...(bookMeta.studyPreferences ? { studyPreferences: preferences } : {}),
      };

      const recentMeaningByWordId = new Map<string, { pos?: string; definition?: string }>();
      if (recentEvents.length > 0) {
        const recentIds = [...new Set(recentEvents.map((event) => event.wordId))];
        const placeholders = recentIds.map(() => "?").join(", ");
        const recentWordRows = db.prepare(`
          SELECT w.id, e.data_json AS entry_json, w.override_json
          FROM wordbook_words w
          JOIN dictionary_entries e ON e.id = w.entry_id
          WHERE w.client_id = ? AND w.wordbook_id = ? AND w.id IN (${placeholders})
        `).all(clientId, id, ...recentIds) as Array<{ id: string; entry_json: string; override_json: string | null }>;
        for (const row of recentWordRows) {
          const entry = JSON.parse(row.override_json ?? row.entry_json) as StudyWordEntry;
          recentMeaningByWordId.set(row.id, shortActivityMeaning(entry));
        }
      }

      return {
        wordbook: wordbookCard,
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
        recentActivity: recentEvents.map((event) => ({
          ...event,
          levelAfter: afterById.get(event.id) ?? 0 as WordLevel,
          ...recentMeaningByWordId.get(event.wordId),
        })),
        calendar,
        week: {
          newCount: weekNewIds.size,
          reviewCount: weekReviewIds.size,
          dictationCount: weekDictationIds.size,
          total: weekTotalIds.size,
        },
        streakDays: streak,
        reviewBreakdown,
        activeRounds,
        finalCheckDue,
        updatedAt: bookMeta.updatedAt,
      };
    });
  }

  override async getUserAvatarByVersion(version: string): Promise<AccountAvatar | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT a.mime_type, a.data, a.version, a.updated_at
        FROM user_avatars a
        JOIN users u ON u.id = a.user_id
        WHERE a.version = ?
      `).get(version) as AvatarRow | undefined;
      if (!row) return null;
      const avatar: AccountAvatar = {
        mimeType: row.mime_type,
        dataBase64: row.data.toString("base64"),
        version: row.version,
        updatedAt: row.updated_at,
      };
      return decodeAccountAvatar(avatar) ? avatar : null;
    });
  }

  override async getUserAvatar(userId: string): Promise<AccountAvatar | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT mime_type, data, version, updated_at
        FROM user_avatars
        WHERE user_id = ?
      `).get(userId) as AvatarRow | undefined;
      if (!row) return null;
      const avatar: AccountAvatar = {
        mimeType: row.mime_type,
        dataBase64: row.data.toString("base64"),
        version: row.version,
        updatedAt: row.updated_at,
      };
      return decodeAccountAvatar(avatar) ? avatar : null;
    });
  }

  override async setUserAvatar(userId: string, input: AccountAvatarInput | null): Promise<AccountUser | null> {
    return await this.serialize(async () => {
      const db = await this.ensureInitialized();
      const row = db.prepare(`
        SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
               a.version AS avatar_version
        FROM users u
        LEFT JOIN user_avatars a ON a.user_id = u.id
        WHERE u.id = ?
      `).get(userId) as UserRow | undefined;
      if (!row) return null;
      let avatarVersion: string | null = null;
      const avatar = input ? createAccountAvatar(input, this.now().toISOString()) : null;
      const bytes = avatar ? decodeAccountAvatar(avatar) : null;
      if (avatar && !bytes) throw new Error("Account avatar payload is invalid");
      let nextGeneration = this.readStudyGeneration(db);
      const write = db.transaction(() => {
        if (avatar && bytes) {
          db.prepare(`
            INSERT INTO user_avatars(user_id, mime_type, data, version, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
              mime_type = excluded.mime_type,
              data = excluded.data,
              version = excluded.version,
              updated_at = excluded.updated_at
          `).run(userId, avatar.mimeType, bytes, avatar.version, avatar.updatedAt);
          avatarVersion = avatar.version;
        } else {
          db.prepare("DELETE FROM user_avatars WHERE user_id = ?").run(userId);
        }
        nextGeneration = this.bumpStudyGeneration(db);
      });
      write.immediate();
      this.studyGeneration = nextGeneration;
      this.clearCachedState();
      return userFromRow({ ...row, avatar_version: avatarVersion });
    });
  }

  override async exportUserData(userId: string): Promise<unknown | null> {
    const exported = await super.exportUserData(userId);
    if (!exported || typeof exported !== "object") return exported;
    const avatar = await this.getUserAvatar(userId);
    if (avatar && "account" in exported && exported.account && typeof exported.account === "object") {
      (exported.account as Record<string, unknown>).avatar = avatar;
    }
    return exported;
  }

  protected async refreshBeforeOperation(): Promise<void> {
    const db = await this.open();
    const generation = this.readStudyGeneration(db);
    if (this.studyGeneration !== undefined && generation !== this.studyGeneration) {
      this.clearCachedState();
    }
    this.studyGeneration = generation;
  }

  protected override shouldRetryPersistenceError(error: unknown): boolean {
    return error instanceof StaleStudyStateError;
  }

  /** Select only stable wordbook-word ids from the indexed FSRS projection. */
  protected override async selectStudyRoundWordIds(context: StudyRoundSelectionContext): Promise<string[] | null> {
    const db = await this.open();
    const tz = context.fsrs.timeZone;
    const today = learningDayOf(context.now.getTime(), tz);
    const excluded = context.excludeWordIds;
    const available = (ids: string[], limit: number) => ids.filter((id) => !excluded.has(id)).slice(0, limit);
    if (context.mode === "new") {
      // Drive from the learned words (the per-book FSRS index), not from every word in the book.
      const completedToday = (db.prepare(`
        SELECT COUNT(*) AS count FROM study_states s
        WHERE s.client_id = ? AND s.wordbook_id = ? AND s.fsrs_first_learned_at >= ? AND s.fsrs_first_learned_at < ?
          AND EXISTS (
            SELECT 1 FROM wordbook_words w
            WHERE w.client_id = s.client_id AND w.wordbook_id = s.wordbook_id AND w.id = s.wordbook_word_id AND w.deleted_at IS NULL
          )
      `).get(
        context.clientId,
        context.wordbookId,
        new Date(learningDayStart(today, tz)).toISOString(),
        new Date(learningDayStart(today + 1, tz)).toISOString(),
      ) as { count: number }).count;
      const limit = context.scope === "ahead"
        ? Math.min(context.groupSize, Math.max(1, context.preferences.plan.newWords))
        : Math.min(context.groupSize, Math.max(0, context.preferences.plan.newWords - completedToday));
      if (limit === 0) return [];
      if (context.preferences.plan.newWordOrder === "book") {
        return available((db.prepare(`
          SELECT w.id
          FROM wordbook_words w
          LEFT JOIN study_states s
            ON s.client_id = ?
            AND s.wordbook_id = w.wordbook_id
            AND s.wordbook_word_id = w.id
          WHERE w.client_id = ?
            AND w.wordbook_id = ?
            AND w.deleted_at IS NULL
            AND COALESCE(s.fsrs_level, 0) = 0
          ORDER BY w.position
          LIMIT ?
        `).all(context.clientId, context.clientId, context.wordbookId, limit + excluded.size) as Array<{ id: string }>).map((row) => row.id), limit);
      }
      // Shuffled or automatic: rank the in-memory word list (already in book order), skipping only the
      // learned words read from the covering FSRS index. No per-word SQL row for the whole book.
      const learned = new Set((db.prepare(`
        SELECT wordbook_word_id AS id FROM study_states
        WHERE client_id = ? AND wordbook_id = ? AND fsrs_level > 0
      `).all(context.clientId, context.wordbookId) as Array<{ id: string }>).map((row) => row.id));
      return pickNewWords(
        context.words.filter((word) => !learned.has(word.id) && !excluded.has(word.id)),
        shouldShuffleNewWords(context.preferences.plan.newWordOrder, context.words),
        limit,
      ).map((word) => word.id);
    }

    const base = `
      FROM study_states s
      JOIN wordbook_words w
        ON w.client_id = s.client_id
        AND w.id = s.wordbook_word_id
        AND w.wordbook_id = s.wordbook_id
        AND w.deleted_at IS NULL
      WHERE s.client_id = ?
        AND s.wordbook_id = ?
        AND s.fsrs_level > 0
        AND COALESCE(s.fsrs_suspended, 0) = 0
    `;
    const columns = `s.wordbook_word_id AS id, s.last_studied_at, ${FSRS_COLUMNS}`;
    if (context.scope === "ahead") {
      return available((db.prepare(`
        SELECT s.wordbook_word_id AS id ${base}
          AND s.fsrs_due > ?
          AND (s.fsrs_last_review_at IS NULL OR s.fsrs_last_review_at < ?)
        ORDER BY s.fsrs_due, w.position
        LIMIT ?
      `).all(
        context.clientId,
        context.wordbookId,
        context.now.toISOString(),
        new Date(learningDayStart(today, tz)).toISOString(),
        context.groupSize + excluded.size,
      ) as Array<{ id: string }>).map((row) => row.id), context.groupSize);
    }

    const due = db.prepare(`
      SELECT ${columns} ${base}
        AND s.fsrs_due <= ?
      ORDER BY s.fsrs_due, w.position
    `).all(context.clientId, context.wordbookId, context.now.toISOString()) as FsrsRow[];
    const lanes: Record<StudyReviewLane, Array<{ id: string; state: WordStudyState }>> = {
      protected: [],
      regular: [],
      backlog: [],
    };
    for (const row of due) {
      if (excluded.has(row.id)) continue;
      const state = fsrsStateFromRow(row, tz);
      const lane = studyReviewLane(state, context.now);
      if (lane) lanes[lane].push({ id: row.id, state });
    }
    lanes.protected.sort((left, right) =>
      Number(right.state.relearning) - Number(left.state.relearning)
      || stateDueTimestamp(left.state) - stateDueTimestamp(right.state));
    lanes.regular.sort((left, right) => stateDueTimestamp(left.state) - stateDueTimestamp(right.state));
    lanes.backlog.sort((left, right) => stateDueTimestamp(left.state) - stateDueTimestamp(right.state));
    if (context.scope === "backlog") {
      return lanes.backlog.slice(0, context.groupSize).map((item) => item.id);
    }
    const completed = completedReviewLanes(context.events, context.fsrs, today);
    const remainingBacklog = Math.max(0, context.preferences.plan.backlogReviews - completed.backlog.size);
    return [...lanes.protected, ...lanes.regular, ...lanes.backlog.slice(0, remainingBacklog)]
      .slice(0, context.groupSize)
      .map((item) => item.id);
  }

  protected async load(): Promise<State> {
    const db = await this.ensureInitialized();

    const readSnapshot = db.transaction(() => {
      const clients = loadPrivateClients(db);
      const users = (db.prepare(`
      SELECT u.id, u.username, u.password_hash, u.client_id, u.role, u.created_at,
             a.version AS avatar_version
      FROM users u
      LEFT JOIN user_avatars a ON a.user_id = u.id
      `).all() as UserRow[]).map(userFromRow);
      // Sessions are read and mutated directly against SQLite to avoid cloning the
      // full compatibility snapshot on login/logout.
      const catalog = (db.prepare("SELECT data_json FROM catalog").all() as JsonRow[])
        .map((row) => JSON.parse(row.data_json) as CatalogWordbook);
      const revisions = (db.prepare("SELECT data_json FROM catalog_revisions").all() as JsonRow[])
        .map((row) => JSON.parse(row.data_json) as CatalogRevision);
      const contributions = (db.prepare("SELECT data_json FROM catalog_contributions").all() as JsonRow[])
        .map((row) => JSON.parse(row.data_json) as CatalogContribution);

      const fsrsCutoverAt = readFsrsCutover(db);
      return migrate({
        version: 6, catalog, revisions, contributions, clients, users, userAvatars: {}, sessions: [],
        ...(fsrsCutoverAt ? { fsrsCutoverAt } : {}),
      });
    });
    return readSnapshot();
  }

  protected async save(state: State, previous?: State): Promise<void> {
    const db = await this.open();
    const before = previous ?? EMPTY();
    const expectedGeneration = this.studyGeneration ?? this.readStudyGeneration(db);
    let nextGeneration: number | undefined;
    const write = db.transaction(() => {
      if (this.readStudyGeneration(db) !== expectedGeneration) throw new StaleStudyStateError();
      const changesBefore = (db.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
      if (before.clients !== state.clients) syncPrivateClients(db, before, state);
      if (before.users !== state.users) this.syncUsers(db, before, state);
      if (before.catalog !== state.catalog) this.syncCatalog(db, before, state);
      if (before.revisions !== state.revisions) this.syncRevisions(db, before, state);
      if (before.contributions !== state.contributions) this.syncContributions(db, before, state);
      const changesAfter = (db.prepare("SELECT total_changes() AS count").get() as { count: number }).count;
      if (changesAfter > changesBefore) nextGeneration = this.bumpStudyGeneration(db);
    });
    write.immediate();
    if (nextGeneration !== undefined) this.studyGeneration = nextGeneration;
  }

  private async open(): Promise<Database.Database> {
    if (this.database?.open) return this.database;
    await mkdir(dirname(this.databaseFile), { recursive: true });
    const db = new Database(this.databaseFile);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    this.createSchema(db);
    this.database = db;
    return db;
  }

  private createSchema(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY,
        data_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        client_id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_avatars (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
        data BLOB NOT NULL CHECK (length(data) BETWEEN 1 AND 524288),
        version TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS user_avatars_version_idx ON user_avatars(version);
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
      CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at);
      CREATE TABLE IF NOT EXISTS catalog (
        id TEXT PRIMARY KEY,
        owner_client_id TEXT,
        author_user_id TEXT,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'unlisted', 'private')),
        created_at TEXT NOT NULL,
        uses INTEGER NOT NULL,
        rating REAL NOT NULL,
        share_code TEXT NOT NULL UNIQUE,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS catalog_visibility_created_idx ON catalog(visibility, created_at DESC);
      CREATE INDEX IF NOT EXISTS catalog_owner_idx ON catalog(owner_client_id);
      CREATE INDEX IF NOT EXISTS catalog_author_user_idx ON catalog(author_user_id);
      CREATE INDEX IF NOT EXISTS catalog_uses_idx ON catalog(uses DESC);
      CREATE INDEX IF NOT EXISTS catalog_rating_idx ON catalog(rating DESC);
      CREATE TABLE IF NOT EXISTS catalog_revisions (
        id TEXT PRIMARY KEY,
        catalog_id TEXT NOT NULL REFERENCES catalog(id) ON DELETE CASCADE,
        parent_revision_id TEXT,
        kind TEXT NOT NULL CHECK (kind IN ('initial', 'update', 'merge', 'revert')),
        author_user_id TEXT,
        committer_user_id TEXT,
        created_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS catalog_revisions_catalog_created_idx ON catalog_revisions(catalog_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS catalog_revisions_parent_idx ON catalog_revisions(parent_revision_id);
      CREATE INDEX IF NOT EXISTS catalog_revisions_author_idx ON catalog_revisions(author_user_id);
      CREATE TABLE IF NOT EXISTS catalog_contributions (
        id TEXT PRIMARY KEY,
        catalog_id TEXT NOT NULL REFERENCES catalog(id) ON DELETE CASCADE,
        contributor_user_id TEXT,
        source_wordbook_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'merged', 'closed')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS catalog_contributions_catalog_status_idx ON catalog_contributions(catalog_id, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS catalog_contributions_contributor_status_idx ON catalog_contributions(contributor_user_id, status, created_at DESC);
    `);
    db.prepare("INSERT INTO metadata(key, value) VALUES (?, '0') ON CONFLICT(key) DO NOTHING").run(STUDY_STATE_GENERATION_KEY);
    const userColumns = db.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
    if (!userColumns.some((column) => column.name === "role")) {
      db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin'))");
    }
    const catalogColumns = db.prepare("PRAGMA table_info(catalog)").all() as Array<{ name: string }>;
    if (!catalogColumns.some((column) => column.name === "updated_at")) {
      db.exec("ALTER TABLE catalog ADD COLUMN updated_at TEXT");
    }
    if (!catalogColumns.some((column) => column.name === "head_revision_id")) {
      db.exec("ALTER TABLE catalog ADD COLUMN head_revision_id TEXT");
    }
    db.exec("CREATE INDEX IF NOT EXISTS catalog_visibility_updated_idx ON catalog(visibility, updated_at DESC)");
    createPrivateStateSchema(db);
  }

  private readStudyGeneration(db: Database.Database): number {
    const row = db.prepare("SELECT value FROM metadata WHERE key = ?").get(STUDY_STATE_GENERATION_KEY) as { value: string } | undefined;
    const parsed = Number(row?.value ?? 0);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  private bumpStudyGeneration(db: Database.Database): number {
    const previous = this.readStudyGeneration(db);
    db.prepare("UPDATE metadata SET value = CAST(value AS INTEGER) + 1 WHERE key = ?").run(STUDY_STATE_GENERATION_KEY);
    const generation = this.readStudyGeneration(db);
    // This release keeps fsrs_* columns current in the same transaction; an older release would not.
    // Only carry the marker forward when the projection already matched: if an older release wrote
    // in between, the mismatch must survive so the next start rebuilds the projection.
    if (readFsrsProjectionGeneration(db) === String(previous)) markFsrsProjectionCurrent(db, generation);
    return generation;
  }

  private async importLegacyJsonIfNeeded(db: Database.Database): Promise<void> {
    if (db.prepare("SELECT 1 FROM metadata WHERE key = ?").get(LEGACY_IMPORT_KEY)) return;
    const counts = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM clients) +
        (SELECT COUNT(*) FROM users) +
        (SELECT COUNT(*) FROM sessions) +
        (SELECT COUNT(*) FROM catalog) AS count
    `).get() as { count: number };

    let legacy: State | null = null;
    if (counts.count === 0 && this.legacyJsonFile) {
      try {
        legacy = migrate(JSON.parse(await readFile(this.legacyJsonFile, "utf8")) as unknown);
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
      }
    }

    const importOnce = db.transaction(() => {
      if (db.prepare("SELECT 1 FROM metadata WHERE key = ?").get(LEGACY_IMPORT_KEY)) return;
      if (legacy) {
        const empty = EMPTY();
        this.syncLegacyClients(db, empty, legacy);
        this.syncUsers(db, empty, legacy);
        this.syncUserAvatars(db, empty, legacy);
        this.syncCatalog(db, empty, legacy);
        this.syncRevisions(db, empty, legacy);
        this.syncContributions(db, empty, legacy);
        this.syncSessions(db, empty, legacy);
      }
      db.prepare("INSERT INTO metadata(key, value) VALUES (?, ?)").run(
        LEGACY_IMPORT_KEY,
        legacy ? "imported" : counts.count === 0 ? "no-source" : "skipped-nonempty",
      );
      db.prepare("INSERT INTO metadata(key, value) VALUES ('state_version', '6') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    });
    importOnce.immediate();
  }

  /** Stage legacy JSON rows for the one-time normalized private-state migration. */
  private syncLegacyClients(db: Database.Database, before: State, after: State): void {
    const upsert = db.prepare("INSERT INTO clients(client_id, data_json) VALUES (?, ?) ON CONFLICT(client_id) DO UPDATE SET data_json = excluded.data_json");
    const remove = db.prepare("DELETE FROM clients WHERE client_id = ?");
    for (const [id, value] of Object.entries(after.clients)) {
      if (!same(before.clients[id], value)) upsert.run(id, JSON.stringify(value));
    }
    for (const id of Object.keys(before.clients)) if (!(id in after.clients)) remove.run(id);
  }

  private syncUsers(db: Database.Database, before: State, after: State): void {
    const old = keyed(before.users, (user) => user.id);
    const current = keyed(after.users, (user) => user.id);
    const upsert = db.prepare(`
      INSERT INTO users(id, username, password_hash, client_id, role, created_at)
      VALUES (@id, @username, @passwordHash, @clientId, @role, @createdAt)
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username,
        password_hash = excluded.password_hash,
        client_id = excluded.client_id,
        role = excluded.role,
        created_at = excluded.created_at
    `);
    const remove = db.prepare("DELETE FROM users WHERE id = ?");
    for (const user of after.users) if (!same(old.get(user.id), user)) upsert.run(user);
    for (const id of old.keys()) if (!current.has(id)) remove.run(id);
  }

  /** Used only by the one-time JSON import; ordinary SQLite avatar I/O stays lazy. */
  private syncUserAvatars(db: Database.Database, before: State, after: State): void {
    const upsert = db.prepare(`
      INSERT INTO user_avatars(user_id, mime_type, data, version, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        mime_type = excluded.mime_type,
        data = excluded.data,
        version = excluded.version,
        updated_at = excluded.updated_at
    `);
    const remove = db.prepare("DELETE FROM user_avatars WHERE user_id = ?");
    for (const [userId, avatar] of Object.entries(after.userAvatars)) {
      if (same(before.userAvatars[userId], avatar)) continue;
      const bytes = decodeAccountAvatar(avatar);
      if (bytes) upsert.run(userId, avatar.mimeType, bytes, avatar.version, avatar.updatedAt);
    }
    for (const userId of Object.keys(before.userAvatars)) {
      if (!(userId in after.userAvatars)) remove.run(userId);
    }
  }

  private syncSessions(db: Database.Database, before: State, after: State): void {
    const old = keyed(before.sessions, (session) => session.tokenHash);
    const current = keyed(after.sessions, (session) => session.tokenHash);
    const upsert = db.prepare(`
      INSERT INTO sessions(token_hash, user_id, expires_at, created_at)
      VALUES (@tokenHash, @userId, @expiresAt, @createdAt)
      ON CONFLICT(token_hash) DO UPDATE SET
        user_id = excluded.user_id,
        expires_at = excluded.expires_at,
        created_at = excluded.created_at
    `);
    const remove = db.prepare("DELETE FROM sessions WHERE token_hash = ?");
    for (const session of after.sessions) if (!same(old.get(session.tokenHash), session)) upsert.run(session);
    for (const tokenHash of old.keys()) if (!current.has(tokenHash)) remove.run(tokenHash);
  }

  private syncCatalog(db: Database.Database, before: State, after: State): void {
    const old = keyed(before.catalog, (book) => book.id);
    const current = keyed(after.catalog, (book) => book.id);
    const upsert = db.prepare(`
      INSERT INTO catalog(
        id, owner_client_id, author_user_id, title, author, visibility,
        created_at, updated_at, head_revision_id, uses, rating, share_code, data_json
      ) VALUES (
        @id, @ownerClientId, @authorUserId, @title, @author, @visibility,
        @createdAt, @updatedAt, @headRevisionId, @uses, @rating, @shareCode, @dataJson
      )
      ON CONFLICT(id) DO UPDATE SET
        owner_client_id = excluded.owner_client_id,
        author_user_id = excluded.author_user_id,
        title = excluded.title,
        author = excluded.author,
        visibility = excluded.visibility,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        head_revision_id = excluded.head_revision_id,
        uses = excluded.uses,
        rating = excluded.rating,
        share_code = excluded.share_code,
        data_json = excluded.data_json
    `);
    const remove = db.prepare("DELETE FROM catalog WHERE id = ?");
    for (const book of after.catalog) {
      if (same(old.get(book.id), book)) continue;
      upsert.run({
        id: book.id,
        ownerClientId: book.ownerClientId ?? null,
        authorUserId: book.authorUserId ?? null,
        title: book.title,
        author: book.author,
        visibility: book.visibility,
        createdAt: book.createdAt,
        updatedAt: book.updatedAt,
        headRevisionId: book.headRevisionId,
        uses: book.uses,
        rating: book.rating,
        shareCode: book.shareCode,
        dataJson: JSON.stringify(book),
      });
    }
    for (const id of old.keys()) if (!current.has(id)) remove.run(id);
  }

  private syncRevisions(db: Database.Database, before: State, after: State): void {
    const old = keyed(before.revisions, (revision) => revision.id);
    const current = keyed(after.revisions, (revision) => revision.id);
    const upsert = db.prepare(`
      INSERT INTO catalog_revisions(
        id, catalog_id, parent_revision_id, kind, author_user_id,
        committer_user_id, created_at, data_json
      ) VALUES (
        @id, @catalogId, @parentRevisionId, @kind, @authorUserId,
        @committerUserId, @createdAt, @dataJson
      )
      ON CONFLICT(id) DO UPDATE SET
        catalog_id = excluded.catalog_id,
        parent_revision_id = excluded.parent_revision_id,
        kind = excluded.kind,
        author_user_id = excluded.author_user_id,
        committer_user_id = excluded.committer_user_id,
        created_at = excluded.created_at,
        data_json = excluded.data_json
    `);
    const remove = db.prepare("DELETE FROM catalog_revisions WHERE id = ?");
    for (const revision of after.revisions) {
      if (same(old.get(revision.id), revision)) continue;
      upsert.run({
        id: revision.id,
        catalogId: revision.catalogId,
        parentRevisionId: revision.parentRevisionId ?? null,
        kind: revision.kind,
        authorUserId: revision.authorUserId ?? null,
        committerUserId: revision.committerUserId ?? null,
        createdAt: revision.createdAt,
        dataJson: JSON.stringify(revision),
      });
    }
    for (const id of old.keys()) if (!current.has(id)) remove.run(id);
  }

  private syncContributions(db: Database.Database, before: State, after: State): void {
    const old = keyed(before.contributions, (contribution) => contribution.id);
    const current = keyed(after.contributions, (contribution) => contribution.id);
    const upsert = db.prepare(`
      INSERT INTO catalog_contributions(
        id, catalog_id, contributor_user_id, source_wordbook_id,
        status, created_at, updated_at, data_json
      ) VALUES (
        @id, @catalogId, @contributorUserId, @sourceWordbookId,
        @status, @createdAt, @updatedAt, @dataJson
      )
      ON CONFLICT(id) DO UPDATE SET
        catalog_id = excluded.catalog_id,
        contributor_user_id = excluded.contributor_user_id,
        source_wordbook_id = excluded.source_wordbook_id,
        status = excluded.status,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        data_json = excluded.data_json
    `);
    const remove = db.prepare("DELETE FROM catalog_contributions WHERE id = ?");
    for (const contribution of after.contributions) {
      if (same(old.get(contribution.id), contribution)) continue;
      upsert.run({
        id: contribution.id,
        catalogId: contribution.catalogId,
        contributorUserId: contribution.contributorUserId ?? null,
        sourceWordbookId: contribution.sourceWordbookId,
        status: contribution.status,
        createdAt: contribution.createdAt,
        updatedAt: contribution.updatedAt,
        dataJson: JSON.stringify(contribution),
      });
    }
    for (const id of old.keys()) if (!current.has(id)) remove.run(id);
  }
}
