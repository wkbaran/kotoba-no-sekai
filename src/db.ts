import Database from 'better-sqlite3';
import path from 'path';
import type { WordRecord } from './types.js';
import type { DictionaryResult, LookupCache } from './dictionary.js';

export interface SeenWord {
  word: string;
  reading: string;
  exampleLength: number;
  seenAt: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const NO_ENTRY_MAX_AGE_DAYS = 180;

export class WordDatabase {
  private db: Database.Database;
  private lookupCaches = new Map<number, LookupCache>();

  constructor(dbPath: string) {
    const resolved = path.isAbsolute(dbPath) ? dbPath : path.resolve(process.cwd(), dbPath);
    this.db = new Database(resolved);
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS seen_words (
        word          TEXT NOT NULL,
        reading       TEXT NOT NULL,
        example_length INTEGER NOT NULL DEFAULT 0,
        seen_at       TEXT NOT NULL,
        record_json      TEXT,
        last_reviewed_at TEXT,
        PRIMARY KEY (word, reading)
      );

      CREATE TABLE IF NOT EXISTS run_log (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        run_date   TEXT NOT NULL,
        word_count INTEGER NOT NULL,
        sources    TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      -- Jisho answers, so articles seen on earlier runs don't cost a lookup per
      -- word every run. result_json is NULL when Jisho had no usable entry.
      CREATE TABLE IF NOT EXISTS lookup_cache (
        word        TEXT PRIMARY KEY,
        result_json TEXT,
        fetched_at  TEXT NOT NULL
      );
    `);
    this.migrateColumns();
  }

  /** Add columns introduced after the table was first created, for existing databases. */
  private migrateColumns(): void {
    const columns = this.db.prepare(`PRAGMA table_info(seen_words)`).all() as { name: string }[];
    const names = new Set(columns.map(c => c.name));
    if (!names.has('record_json')) {
      this.db.exec(`ALTER TABLE seen_words ADD COLUMN record_json TEXT`);
    }
    if (!names.has('last_reviewed_at')) {
      this.db.exec(`ALTER TABLE seen_words ADD COLUMN last_reviewed_at TEXT`);
    }
    // Version 1: lookups once fell back to Jisho's first result when nothing
    // matched exactly, so the cache holds wrong answers (フィ as フィルム).
    // They can't be told apart from good ones, so drop the lot once.
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version < 1) {
      this.db.exec(`DELETE FROM lookup_cache`);
      this.db.pragma('user_version = 1');
    }
  }

  /**
   * A LookupCache backed by the lookup_cache table. Entries are kept for good:
   * JLPT levels don't change, and a taught word keeps its own copy of the
   * definition. A "no entry" answer older than noEntryMaxAgeDays counts as
   * missing, since the dictionary does add words (new loanwords, slang).
   */
  lookupCache(noEntryMaxAgeDays = NO_ENTRY_MAX_AGE_DAYS): LookupCache {
    const memo = this.lookupCaches.get(noEntryMaxAgeDays);
    if (memo) return memo;
    const get = this.db.prepare('SELECT result_json, fetched_at FROM lookup_cache WHERE word = ?');
    const set = this.db.prepare(`
      INSERT INTO lookup_cache (word, result_json, fetched_at) VALUES (?, ?, ?)
      ON CONFLICT(word) DO UPDATE SET result_json = excluded.result_json, fetched_at = excluded.fetched_at
    `);
    const cache: LookupCache = {
      get(word: string): DictionaryResult | null | undefined {
        const row = get.get(word) as { result_json: string | null; fetched_at: string } | undefined;
        if (!row) return undefined;
        if (row.result_json === null) {
          return Date.now() - Date.parse(row.fetched_at) > noEntryMaxAgeDays * DAY_MS ? undefined : null;
        }
        try {
          return JSON.parse(row.result_json) as DictionaryResult;
        } catch {
          return undefined;
        }
      },
      set(word: string, result: DictionaryResult | null): void {
        set.run(word, result === null ? null : JSON.stringify(result), new Date().toISOString());
      },
    };
    this.lookupCaches.set(noEntryMaxAgeDays, cache);
    return cache;
  }

  hasSeen(word: string, reading: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM seen_words WHERE word = ? AND reading = ?')
      .get(word, reading);
    return row !== undefined;
  }

  /** Returns existing example length, or -1 if word not seen */
  getExampleLength(word: string, reading: string): number {
    const row = this.db
      .prepare('SELECT example_length FROM seen_words WHERE word = ? AND reading = ?')
      .get(word, reading) as { example_length: number } | undefined;
    return row ? row.example_length : -1;
  }

  markSeen(record: WordRecord): void {
    const exampleLength = record.examples.reduce((sum, ex) => sum + ex.plain.length, 0);
    this.db
      .prepare(`
        INSERT INTO seen_words (word, reading, example_length, seen_at, record_json)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(word, reading) DO UPDATE SET
          example_length = excluded.example_length,
          seen_at = excluded.seen_at,
          record_json = excluded.record_json
      `)
      .run(record.word, record.reading, exampleLength, record.date, JSON.stringify(record));
  }

  /**
   * Pick a previously-taught word to resurface for review: words never
   * reviewed before come first (oldest-taught first), then the
   * least-recently-reviewed one, so the whole learned pool cycles over time.
   * Only words with a stored snapshot are eligible — words learned before
   * this feature shipped won't be until they're re-taught.
   */
  pickReviewWord(): WordRecord | null {
    const row = this.db
      .prepare(`
        SELECT record_json FROM seen_words
        WHERE record_json IS NOT NULL
        ORDER BY
          CASE WHEN last_reviewed_at IS NULL THEN 0 ELSE 1 END,
          COALESCE(last_reviewed_at, seen_at) ASC
        LIMIT 1
      `)
      .get() as { record_json: string } | undefined;

    if (!row) return null;
    try {
      return JSON.parse(row.record_json) as WordRecord;
    } catch {
      return null;
    }
  }

  /**
   * Fill in record_json for a seen word that doesn't have one yet, so it
   * becomes eligible for review. Returns 'updated', 'already-had-one', or
   * 'not-found' (no matching seen_words row for this word/reading).
   */
  backfillSnapshot(record: WordRecord): 'updated' | 'already-had-one' | 'not-found' {
    const row = this.db
      .prepare('SELECT record_json FROM seen_words WHERE word = ? AND reading = ?')
      .get(record.word, record.reading) as { record_json: string | null } | undefined;

    if (!row) return 'not-found';
    if (row.record_json) return 'already-had-one';

    this.db
      .prepare('UPDATE seen_words SET record_json = ? WHERE word = ? AND reading = ?')
      .run(JSON.stringify(record), record.word, record.reading);
    return 'updated';
  }

  markReviewed(word: string, reading: string, date: string): void {
    this.db
      .prepare('UPDATE seen_words SET last_reviewed_at = ? WHERE word = ? AND reading = ?')
      .run(date, word, reading);
  }

  logRun(date: string, wordCount: number, sources: string[]): void {
    this.db
      .prepare('INSERT INTO run_log (run_date, word_count, sources) VALUES (?, ?, ?)')
      .run(date, wordCount, sources.join(', '));
  }

  close(): void {
    this.db.close();
  }
}
