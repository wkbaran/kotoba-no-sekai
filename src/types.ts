// ────────────────────────────────────────────────────────
// Shared types for Kotoba no Sekai
// ────────────────────────────────────────────────────────

export type Level = 'beginner' | 'intermediate' | 'advanced' | 'all';
export type JlptLevel = 'N5' | 'N4' | 'N3' | 'N2' | 'N1' | 'unknown';
export type TtsProvider = 'auto' | 'openai' | 'elevenlabs' | 'browser' | 'disabled';
export type TranslationProvider = 'auto' | 'ollama' | 'google' | 'disabled';
export type PublishProvider = 's3' | 'r2';

export interface PublishConfig {
  provider: PublishProvider;
  s3?: {
    bucket?: string;
    region?: string;
    prefix?: string;
  };
  r2?: {
    bucket?: string;
    account_id: string;
    prefix?: string;
  };
}

// ── Config ──────────────────────────────────────────────

export interface AppConfig {
  publish?: PublishConfig;
  level: Level;
  /**
   * Level to fill the run with when `level` turns up fewer than
   * max_words_per_run new words. Unset means no fallback.
   */
  fallback_level?: Level;
  max_words_per_run: number;
  max_examples_per_word: number;
  min_word_length: number;
  jisho_delay_ms: number;
  /** Number of articles to scrape/analyze concurrently while searching for words. */
  fetch_concurrency: number;
  output: {
    json: string;
    html: string;
    markdown: string;
  };
  database: {
    path: string;
  };
  tts: {
    provider: TtsProvider;
    openai: {
      voice: string;
      model: string;
    };
    elevenlabs: {
      voice_id: string;
      model_id: string;
    };
  };
  translation: {
    provider: TranslationProvider;
    ollama: {
      url: string;
      model: string;
    };
    google: {
      // API key read from GOOGLE_API_KEY env var
    };
  };
}

/**
 * Describes how to pull articles out of an arbitrary JSON API response.
 * Field paths use dot notation to reach nested properties (e.g. "article.url").
 */
export interface JsonFeedMapping {
  /** Dot path to the array of items within the response. Omit if the response root is the array. */
  itemsPath?: string;
  /** Dot path (within each item) to the article URL. Required. */
  urlField: string;
  /** Dot path (within each item) to the article title. */
  titleField?: string;
  /** Dot path (within each item) to inline article body/HTML, if the API embeds it. */
  contentField?: string;
  /** Dot path (within each item) to a parseable publish date/timestamp, for newest-first ordering. */
  dateField?: string;
}

export interface FeedSource {
  url: string;
  domain: string;
  name: string;
  enabled: boolean;
  /** Feed format. Defaults to 'rss' when omitted. */
  type?: 'rss' | 'json';
  /** Required when type is 'json'; describes how to read articles out of the response. */
  json?: JsonFeedMapping;
  /**
   * CSS selector for the article body on this feed's scraped pages, tried before
   * the generic ones. For sites whose first <article> is not the article.
   */
  selector?: string;
  /**
   * Skip items older than this many days (and undated ones). For sites whose
   * articles go behind a paywall after a while, or feeds that keep stale items.
   */
  max_age_days?: number;
  /**
   * Ignore the feed's own article text and always scrape the page. For feeds
   * whose descriptions are summaries long enough to pass for the article.
   */
  always_scrape?: boolean;
}

export interface SourcesConfig {
  feeds: FeedSource[];
}

// ── Pipeline ─────────────────────────────────────────────

export interface ArticleContent {
  url: string;
  title: string;
  domain: string;
  text: string; // plain text, sentences separated by spaces
  /** Prose-only extract (headings/list items excluded) kept as a backup in case sourceUrl goes offline. */
  archivalText: string;
}

/**
 * Lightweight article metadata listed from a feed before its full text is fetched.
 * Lets the pipeline sort/select articles (by date, by feed) before paying for a scrape.
 */
export interface ArticleStub {
  url: string;
  title: string;
  domain: string;
  feedName: string;
  /** Epoch ms of the publish date, or 0 if unknown/unparseable. */
  publishedAt: number;
  /** Raw HTML body already present in the feed, if any (avoids a scrape when long enough). */
  inlineText?: string;
  /** The feed's `selector`, if it has one, for scraping this article. */
  selector?: string;
}

export interface CandidateToken {
  surface: string;   // word as it appears in the article
  baseForm: string;  // dictionary form (基本形)
  reading: string;   // hiragana reading
  pos: string;       // part of speech (日本語)
}

// ── Word record (core output unit) ───────────────────────

export interface ExampleSentence {
  /** Source sentence with target word wrapped in <mark> tags */
  markedHtml: string;
  /**
   * Same sentence, but every kanji word carries a furigana <ruby> reading and
   * (except the target word) links to a Google Translate lookup. Used only by
   * the HTML digest — Anki/JSON output keeps using markedHtml.
   */
  glossedHtml: string;
  /** Plain text version (no HTML tags) */
  plain: string;
  sourceUrl: string;
  /** Backup copy of the source article's prose, in case sourceUrl goes offline. May be empty. */
  articleText: string;
  /** Relative paths from output/web/ to generated audio files, if any */
  audioFile?: string;
  audioFileSlow?: string;
  audioFileVslow?: string;
  /** English translation of the example sentence */
  translation?: string;
  /** HTML-escaped translation with the definition keyword wrapped in <mark> */
  translationMarkedHtml?: string;
}

export interface WordRecord {
  /** Word in kanji (or kana if no kanji form) */
  word: string;
  /** Hiragana reading */
  reading: string;
  /** English part of speech */
  pos: string;
  /** Primary English definition */
  definition: string;
  /** Additional definitions */
  altDefinitions: string[];
  /** Example sentences from the source, with <mark> tags */
  examples: ExampleSentence[];
  /** URL of the source article */
  sourceUrl: string;
  /** Domain tag from sources.yaml */
  domain: string;
  /** JLPT level estimate */
  jlptLevel: JlptLevel;
  /** ISO date string of the run */
  date: string;
  /** Relative paths from output/web/ to word pronunciation audio files, if any */
  wordAudioFile?: string;
  wordAudioFileSlow?: string;
  wordAudioFileVslow?: string;
  /** Which TTS provider generated the audio (for display purposes) */
  audioProvider?: 'openai' | 'elevenlabs';
}

// ── Anki-compatible JSON schema ───────────────────────────

export interface AnkiNote {
  noteType: 'Basic';
  fields: {
    Front: string;   // word + reading
    Back: string;    // definition
    Example: string; // example sentence (HTML)
    Source: string;  // article URL
    Level: string;   // JLPT level
    Domain: string;  // domain tag
  };
}

export interface RunOutput {
  date: string;
  feedName: string;
  wordCount: number;
  words: WordRecord[];
}
