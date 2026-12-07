import { resolve } from "node:path";
import Database from "better-sqlite3";
import { normalizeWord } from "../words/normalize.js";
import type { WordEntry, WordMeaning, WordProvider } from "../words/types.js";

type EntryRow = { lemma: string; phonetic: string; zh_meaning: string | null };
type MeaningRow = { pos: string; definition: string; example: string | null; source_id?: string };
type SuggestionRow = { lemma: string; zh_meaning: string | null };

export type WordSuggestion = {
  word: string;
  zhMeaning?: string;
  kind: "word" | "phrase";
};

export interface WordSuggestionLookup {
  suggest(query: string, limit: number): Promise<WordSuggestion[]>;
}

const POS: Record<string, string> = {
  n: "noun", v: "verb", a: "adjective", s: "adjective", r: "adverb",
};
const HAN_CHAR = /\p{Script=Han}/u;
const HAN_RUN = /[\p{Script=Han}]{2,}/gu;
const SUGGEST_CACHE_MAX_ENTRIES = 500;

interface PreparedQueries {
  health: Database.Statement;
  entryByLemma: Database.Statement;
  meaningsByLemma: Database.Statement;
  wiktionaryVersion: string | undefined;
  hasPrefix2Index: boolean;
  hasLemmaFts: boolean;
  hasZhFts: boolean;
  exactSuggestion: Database.Statement;
  prefixFast?: Database.Statement;
  prefixFallback: Database.Statement;
  containsFts?: Database.Statement;
  containsFallback: Database.Statement;
  zhFts?: Database.Statement;
  zhFallback: Database.Statement;
}

export class SqliteLocalDictionaryProvider implements WordProvider, WordSuggestionLookup {
  private database?: Database.Database;
  private prepared?: PreparedQueries;
  private readonly suggestCache = new Map<string, WordSuggestion[]>();

  constructor(private readonly databaseFile: string) {}

  close(): void {
    this.database?.close();
    this.database = undefined;
    this.prepared = undefined;
    this.suggestCache.clear();
  }

  checkHealth(): void {
    const queries = this.open();
    if (!queries) throw new Error("Local dictionary database is unavailable");
    if (!queries.health.get()) {
      throw new Error("Local dictionary database is empty");
    }
  }

  async lookup(word: string): Promise<WordEntry | null> {
    const queries = this.open();
    if (!queries) return null;
    const lemma = normalizeWord(word);
    const entry = queries.entryByLemma.get(lemma) as EntryRow | undefined;
    if (!entry) return null;
    const rows = queries.meaningsByLemma.all(lemma) as MeaningRow[];
    const meanings: WordMeaning[] = rows.map((row) => ({
      pos: POS[row.pos] ?? row.pos,
      definition: row.definition,
      ...(row.example ? { example: row.example } : {}),
      ...(row.source_id === "wiktionary"
        ? { sourceId: "wiktionary" as const }
        : { sourceId: "open_english_wordnet" as const }),
    }));
    const availableLanguages: Array<"zh" | "en"> = [];
    if (entry.zh_meaning) availableLanguages.push("zh");
    if (meanings.length) availableLanguages.push("en");
    if (!availableLanguages.length) return null;
    const wiktionaryVersion = rows.some((row) => row.source_id === "wiktionary")
      ? queries.wiktionaryVersion
      : undefined;
    return {
      word: entry.lemma,
      phonetic: entry.phonetic ? `/${entry.phonetic.replace(/^[/\[]/, "").replace(/[/\]]$/, "")}/` : "",
      meanings,
      ...(entry.zh_meaning ? { zhMeaning: entry.zh_meaning, zhMeaningSource: "dictionary" as const } : {}),
      availableLanguages,
      sources: [
        ...(rows.some((row) => !row.source_id || row.source_id === "open_english_wordnet") ? [{
          id: "open_english_wordnet" as const,
          name: "Open English WordNet",
          version: "2025",
          license: "CC BY 4.0",
          url: "https://en-word.net/",
        }] : []),
        ...(rows.some((row) => row.source_id === "wiktionary") ? [{
          id: "wiktionary" as const,
          name: "English Wiktionary",
          version: wiktionaryVersion && wiktionaryVersion !== "not-imported"
            ? `Kaikki ${wiktionaryVersion}`
            : "offline extract",
          license: "CC BY-SA 4.0 / GFDL",
          url: `https://en.wiktionary.org/wiki/${encodeURIComponent(entry.lemma.replaceAll(" ", "_"))}`,
        }] : []),
        ...(entry.zh_meaning ? [{
          id: "ecdict" as const,
          name: "ECDICT",
          version: "bc015ed2",
          license: "MIT（仓库声明）",
          url: "https://github.com/skywind3000/ECDICT",
        }] : []),
      ],
      source: "backend",
    };
  }

  async lookupChinese(word: string): Promise<string | undefined> {
    return (await this.lookup(word))?.zhMeaning;
  }

  async suggest(rawQuery: string, limit: number): Promise<WordSuggestion[]> {
    const queries = this.open();
    if (!queries) return [];
    const query = rawQuery.trim().replace(/\s+/g, " ");
    if (!query || limit < 1) return [];

    const chinese = isChineseSuggestionQuery(query);
    if (!chinese && HAN_CHAR.test(query)) return [];

    const normalizedKey = chinese ? `zh:${limit}:${query}` : `en:${limit}:${normalizeWord(query)}`;
    const cached = this.readSuggestCache(normalizedKey);
    if (cached) return cached;

    let suggestions: WordSuggestion[];
    if (chinese) {
      let rows: SuggestionRow[];
      const zhExpr = chineseFtsQuery(query);
      if (!zhExpr) {
        rows = [];
      } else if (queries.zhFts) {
        rows = queries.zhFts.all(zhExpr, query, query, query, limit) as SuggestionRow[];
      } else {
        rows = queries.zhFallback.all(query, query, query, limit) as SuggestionRow[];
      }
      suggestions = rows.map(toSuggestion);
    } else {
      const normalizedQuery = normalizeWord(query);
      if (!normalizedQuery) return [];
      const upperBound = `${normalizedQuery}\uffff`;
      let prefixRows: SuggestionRow[];
      if (queries.prefixFast && normalizedQuery.length >= 2) {
        const exact = queries.exactSuggestion.get(normalizedQuery) as SuggestionRow | undefined;
        const prefixLimit = exact ? limit - 1 : limit;
        const rest = prefixLimit > 0
          ? queries.prefixFast.all(
            normalizedQuery.slice(0, 2),
            normalizedQuery,
            upperBound,
            normalizedQuery,
            prefixLimit,
          ) as SuggestionRow[]
          : [];
        prefixRows = exact ? [exact, ...rest] : rest;
      } else {
        prefixRows = queries.prefixFallback.all(normalizedQuery, upperBound, normalizedQuery, limit) as SuggestionRow[];
      }

      const remaining = limit - prefixRows.length;
      let containsRows: SuggestionRow[] = [];
      if (remaining > 0) {
        if (queries.containsFts) {
          const triExpr = lemmaFtsQuery(normalizedQuery);
          if (triExpr) {
            containsRows = queries.containsFts.all(
              triExpr,
              normalizedQuery,
              normalizedQuery,
              upperBound,
              remaining,
            ) as SuggestionRow[];
          }
        } else {
          containsRows = queries.containsFallback.all(
            normalizedQuery,
            normalizedQuery,
            upperBound,
            remaining,
          ) as SuggestionRow[];
        }
      }

      suggestions = [...prefixRows, ...containsRows].map(toSuggestion);
    }

    this.writeSuggestCache(normalizedKey, suggestions);
    return suggestions;
  }

  private readSuggestCache(key: string): WordSuggestion[] | undefined {
    const hit = this.suggestCache.get(key);
    if (!hit) return undefined;
    this.suggestCache.delete(key);
    this.suggestCache.set(key, hit);
    return hit;
  }

  private writeSuggestCache(key: string, value: WordSuggestion[]): void {
    this.suggestCache.delete(key);
    if (this.suggestCache.size >= SUGGEST_CACHE_MAX_ENTRIES) {
      const oldest = this.suggestCache.keys().next().value;
      if (oldest !== undefined) this.suggestCache.delete(oldest);
    }
    this.suggestCache.set(key, value);
  }

  private open(): PreparedQueries | undefined {
    if (this.database?.open && this.prepared) return this.prepared;
    try {
      const db = new Database(resolve(this.databaseFile), { readonly: true, fileMustExist: true });
      db.pragma("query_only = ON");
      this.database = db;
      this.prepared = this.prepareQueries(db);
      return this.prepared;
    } catch {
      return undefined;
    }
  }

  private prepareQueries(db: Database.Database): PreparedQueries {
    const hasSourceId = (db.prepare("PRAGMA table_info(dictionary_meanings)").all() as Array<{ name?: string }>)
      .some((column) => column.name === "source_id");
    const hasMetadataTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dictionary_metadata'").get(),
    );
    const wiktionaryVersion = hasMetadataTable
      ? (db.prepare("SELECT value FROM dictionary_metadata WHERE key = 'wiktextract_dump_date'").get() as { value?: string } | undefined)?.value
      : undefined;
    const hasPrefix2Index = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'dictionary_entries_prefix2_rank_idx'").get(),
    );
    const hasLemmaFts = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dictionary_lemma_fts'").get(),
    );
    const hasZhFts = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dictionary_zh_fts'").get(),
    );

    return {
      health: db.prepare("SELECT 1 AS ready FROM dictionary_entries LIMIT 1"),
      entryByLemma: db.prepare("SELECT lemma, phonetic, zh_meaning FROM dictionary_entries WHERE lemma = ?"),
      meaningsByLemma: db.prepare(`
        SELECT pos, definition, example${hasSourceId ? ", source_id" : ""}
        FROM dictionary_meanings
        WHERE lemma = ?
        ORDER BY sort_order
        LIMIT 8
      `),
      wiktionaryVersion,
      hasPrefix2Index,
      hasLemmaFts,
      hasZhFts,
      exactSuggestion: db.prepare("SELECT lemma, zh_meaning FROM dictionary_entries WHERE lemma = ?"),
      ...(hasPrefix2Index ? {
        prefixFast: db.prepare(`
          SELECT lemma, zh_meaning
          FROM dictionary_entries
          WHERE substr(lemma, 1, 2) = ?
            AND lemma >= ?
            AND lemma < ?
            AND lemma <> ?
          ORDER BY
            COALESCE(frq, 999999999),
            COALESCE(bnc, 999999999),
            length(lemma),
            lemma
          LIMIT ?
        `),
      } : {}),
      prefixFallback: db.prepare(`
        SELECT lemma, zh_meaning
        FROM dictionary_entries
        WHERE lemma >= ? AND lemma < ?
        ORDER BY
          CASE WHEN lemma = ? THEN 0 ELSE 1 END,
          CASE WHEN frq IS NULL THEN 1 ELSE 0 END,
          frq,
          CASE WHEN bnc IS NULL THEN 1 ELSE 0 END,
          bnc,
          length(lemma),
          lemma
        LIMIT ?
      `),
      ...(hasLemmaFts ? {
        containsFts: db.prepare(`
          SELECT d.lemma, d.zh_meaning
          FROM dictionary_lemma_fts f
          JOIN dictionary_entries d ON d.rowid = f.rowid
          WHERE dictionary_lemma_fts MATCH ?
            AND instr(d.lemma, ?) > 0
            AND NOT (d.lemma >= ? AND d.lemma < ?)
          ORDER BY
            COALESCE(d.frq, 999999999),
            COALESCE(d.bnc, 999999999),
            length(d.lemma),
            d.lemma
          LIMIT ?
        `),
      } : {}),
      containsFallback: db.prepare(`
        SELECT lemma, zh_meaning
        FROM dictionary_entries
        WHERE instr(lemma, ?) > 0
          AND NOT (lemma >= ? AND lemma < ?)
        ORDER BY
          CASE WHEN frq IS NULL THEN 1 ELSE 0 END,
          frq,
          CASE WHEN bnc IS NULL THEN 1 ELSE 0 END,
          bnc,
          length(lemma),
          lemma
        LIMIT ?
      `),
      ...(hasZhFts ? {
        zhFts: db.prepare(`
          SELECT d.lemma, d.zh_meaning
          FROM dictionary_zh_fts f
          JOIN dictionary_entries d ON d.rowid = f.rowid
          WHERE dictionary_zh_fts MATCH ?
            AND instr(d.zh_meaning, ?) > 0
          ORDER BY
            CASE WHEN trim(d.zh_meaning) = ? THEN 0 ELSE 1 END,
            CASE WHEN instr(trim(d.zh_meaning), ?) = 1 THEN 0 ELSE 1 END,
            CASE WHEN d.frq IS NULL THEN 1 ELSE 0 END,
            d.frq,
            length(d.lemma),
            d.lemma
          LIMIT ?
        `),
      } : {}),
      zhFallback: db.prepare(`
        SELECT lemma, zh_meaning
        FROM dictionary_entries
        WHERE zh_meaning IS NOT NULL AND instr(zh_meaning, ?) > 0
        ORDER BY
          CASE WHEN trim(zh_meaning) = ? THEN 0 ELSE 1 END,
          CASE WHEN instr(trim(zh_meaning), ?) = 1 THEN 0 ELSE 1 END,
          CASE WHEN frq IS NULL THEN 1 ELSE 0 END,
          frq,
          length(lemma),
          lemma
        LIMIT ?
      `),
    };
  }
}

export function isChineseSuggestionQuery(value: string): boolean {
  return value.length >= 2 && value.length <= 24 && /^[\p{Script=Han}\s]+$/u.test(value);
}

function chineseFtsQuery(query: string): string | null {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const match of query.matchAll(HAN_RUN)) {
    const run = match[0];
    for (let index = 0; index < run.length - 1; index += 1) {
      const bigram = run.slice(index, index + 2);
      if (!seen.has(bigram)) {
        seen.add(bigram);
        tokens.push(`"${bigram}"`);
      }
    }
  }
  return tokens.length ? tokens.join(" AND ") : null;
}

function lemmaFtsQuery(query: string): string | null {
  if (query.length < 3) return null;
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index <= query.length - 3; index += 1) {
    const trigram = query.slice(index, index + 3);
    if (!seen.has(trigram)) {
      seen.add(trigram);
      tokens.push(`"${trigram.replaceAll('"', '""')}"`);
    }
  }
  return tokens.length ? tokens.join(" AND ") : null;
}

function toSuggestion(row: SuggestionRow): WordSuggestion {
  return {
    word: row.lemma,
    kind: row.lemma.includes(" ") ? "phrase" : "word",
    ...(row.zh_meaning ? { zhMeaning: summarizeChineseMeaning(row.zh_meaning) } : {}),
  };
}

function summarizeChineseMeaning(value: string): string {
  const summary = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
    ?.replace(/\s+/g, " ") ?? "";
  const characters = Array.from(summary);
  return characters.length > 60
    ? `${characters.slice(0, 60).join("")}…`
    : summary;
}
