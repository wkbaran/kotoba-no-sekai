import type {
  AppConfig,
  FeedSource,
  WordRecord,
  ArticleContent,
  ArticleStub,
} from './types.js';
import { WordDatabase } from './db.js';
import { fetchFeedArticles, listFeedItems, resolveArticleText, shuffle } from './feeds.js';
import { getTokenizer, extractCandidates } from './tokenizer.js';
import { lookupWord, levelMatches, createSerialLookup, type DictionaryResult } from './dictionary.js';
import { findExamples } from './sentences.js';
import { writeJsonOutput } from './output/json.js';
import { writeMarkdownOutput } from './output/markdown.js';
import { writeHtmlOutput } from './output/html.js';
import { writeIndexOutput } from './output/index.js';
import { generateAudio, resolveProvider } from './tts.js';
import { resolveTranslationProvider, translateSentence, markTranslation } from './translation.js';
import { scrapeArticleText } from './scraper.js';
import path from 'path';

export interface PipelineResult {
  wordsCollected: number;
  outputPaths: { json: string; markdown: string; html: string };
}

// ── Shared helpers ────────────────────────────────────────

/** Generate TTS audio and translations for all collected records (mutates in place). */
async function enrichRecords(
  records: WordRecord[],
  config: AppConfig,
  htmlDir: string,
  slug: string
): Promise<void> {
  const ttsProvider = resolveProvider(config);
  if (ttsProvider !== 'browser') {
    for (let i = 0; i < records.length; i++) {
      const result = await generateAudio(records[i], i, config, htmlDir, slug);
      if (result) {
        records[i].wordAudioFile      = result.wordAudioFile;
        records[i].wordAudioFileSlow  = result.wordAudioFileSlow;
        records[i].wordAudioFileVslow = result.wordAudioFileVslow;
        records[i].audioProvider = result.provider;
        for (let j = 0; j < result.exampleAudioFiles.length; j++) {
          if (records[i].examples[j]) {
            records[i].examples[j].audioFile      = result.exampleAudioFiles[j];
            records[i].examples[j].audioFileSlow  = result.exampleAudioFilesSlow[j];
            records[i].examples[j].audioFileVslow = result.exampleAudioFilesVslow[j];
          }
        }
      }
    }
  }

  const translationProvider = await resolveTranslationProvider(config);
  if (translationProvider !== 'disabled') {
    console.log(`[pipeline] Translating examples (${translationProvider})...`);
    for (const record of records) {
      for (const example of record.examples) {
        const translation = await translateSentence(example.plain, translationProvider, config);
        if (translation) {
          example.translation = translation;
          example.translationMarkedHtml = markTranslation(
            translation,
            record.definition,
            record.altDefinitions
          );
        }
      }
    }
  }
}

/** Write all output files (JSON, Markdown, HTML digest, index). Returns output paths. */
function writeRunOutputs(
  records: WordRecord[],
  date: string,
  config: AppConfig,
  mode: 'auto' | 'manual',
  reviewRecord: WordRecord | null = null
): { json: string; markdown: string; html: string } {
  const jsonPath = writeJsonOutput(records, date, config.output.json, reviewRecord);
  const mdPath   = writeMarkdownOutput(records, date, config.output.markdown, reviewRecord);
  const htmlPath = writeHtmlOutput(records, date, config.output.html, reviewRecord, mode);
  writeIndexOutput(records, date, config.output.html, mode, config.output.json);
  return { json: jsonPath, markdown: mdPath, html: htmlPath };
}

/** Fetch all articles from the given feeds, shuffled, as a flat list. */
async function fetchAllArticles(
  feeds: FeedSource[]
): Promise<{ article: ArticleContent; feedName: string }[]> {
  const all: { article: ArticleContent; feedName: string }[] = [];
  for (const feed of shuffle([...feeds])) {
    const articles = await fetchFeedArticles(feed);
    shuffle(articles);
    for (const article of articles) {
      all.push({ article, feedName: feed.name });
    }
  }
  shuffle(all);
  return all;
}

/**
 * List stubs from all feeds (parallel, metadata-only) and merge them round-robin
 * by feed, each feed's own list newest-first. This keeps any one large/frequent
 * feed (e.g. NHK Life & Society) from crowding out smaller ones purely on volume,
 * while still preferring the freshest article within each feed's own turn.
 */
export async function buildDiversifiedQueue(feeds: FeedSource[]): Promise<ArticleStub[]> {
  const perFeed = await Promise.all(feeds.map(listFeedItems));
  const lists = perFeed.map(stubs => [...stubs].sort((a, b) => b.publishedAt - a.publishedAt));

  const queue: ArticleStub[] = [];
  const cursors = lists.map(() => 0);
  let remaining = true;
  while (remaining) {
    remaining = false;
    for (let i = 0; i < lists.length; i++) {
      const idx = cursors[i];
      if (idx < lists[i].length) {
        queue.push(lists[i][idx]);
        cursors[i] = idx + 1;
        remaining = true;
      }
    }
  }
  return queue;
}

// ── Article processor ─────────────────────────────────────

async function processArticle(
  article: ArticleContent,
  config: AppConfig,
  db: WordDatabase,
  tokenizer: Awaited<ReturnType<typeof getTokenizer>>,
  maxWords = config.max_words_per_run,
  lookup: (word: string) => Promise<DictionaryResult | null> = w => lookupWord(w, config.jisho_delay_ms, db.lookupCache()),
  attempted: Set<string> = new Set(),
  onFallback?: (record: WordRecord) => void
): Promise<WordRecord[]> {
  const candidates = extractCandidates(article.text, tokenizer, config.min_word_length);
  const results: WordRecord[] = [];

  for (const candidate of candidates) {
    if (results.length >= maxWords) break;

    if (attempted.has(candidate.baseForm)) continue;
    if (db.hasSeen(candidate.baseForm, candidate.reading)) continue;
    attempted.add(candidate.baseForm);

    const dictResult = await lookup(candidate.baseForm);
    if (!dictResult) continue;

    // A word at fallback_level is handed to onFallback rather than returned, so
    // the caller can use it only if the run comes up short.
    const primary = levelMatches(dictResult.jlptLevel, config.level);
    const fallback = !primary && !!onFallback && !!config.fallback_level
      && levelMatches(dictResult.jlptLevel, config.fallback_level);
    if (!primary && !fallback) continue;

    if (db.hasSeen(dictResult.word, dictResult.reading)) continue;

    const examples = findExamples(
      article.text,
      candidate.surface,
      dictResult.word,
      article.url,
      tokenizer,
      article.archivalText,
      config.max_examples_per_word
    );
    if (examples.length === 0) continue;

    const record: WordRecord = {
      word: dictResult.word,
      reading: dictResult.reading,
      pos: dictResult.pos,
      definition: dictResult.definition,
      altDefinitions: dictResult.altDefinitions,
      examples,
      sourceUrl: article.url,
      domain: article.domain,
      jlptLevel: dictResult.jlptLevel,
      date: new Date().toLocaleDateString('en-CA'),
    };

    if (fallback) {
      onFallback!(record);
      continue;
    }

    console.log(`[pipeline] ✓ ${record.word}【${record.reading}】 ${record.jlptLevel} (${record.pos})`);
    results.push(record);
  }

  return results;
}

// ── Standard automated pipeline ──────────────────────────

export async function runPipeline(
  config: AppConfig,
  feeds: FeedSource[],
  date: string
): Promise<PipelineResult> {
  const db = new WordDatabase(config.database.path);
  const tokenizer = await getTokenizer();

  console.log(`[pipeline] Target: ${config.max_words_per_run} words at level "${config.level}"`);

  const queue = await buildDiversifiedQueue(feeds);
  const jishoLookup = createSerialLookup(config.jisho_delay_ms, db.lookupCache());
  const attemptedBaseForms = new Set<string>();

  const collectedPairs: { article: ArticleContent; record: WordRecord; feedName: string }[] = [];
  // Words at fallback_level met along the way, used only if the run comes up
  // short. Keeping them costs nothing: the lookups happen anyway.
  const fallbackPairs: typeof collectedPairs = [];
  let cursor = 0;

  async function worker(): Promise<void> {
    for (;;) {
      if (collectedPairs.length >= config.max_words_per_run) return;
      const stub = queue[cursor];
      if (!stub) return;
      cursor++;

      const { text, archivalText } = await resolveArticleText(stub);
      if (text.trim().length < 50) continue;

      const article: ArticleContent = { url: stub.url, title: stub.title, domain: stub.domain, text, archivalText };
      const [record] = await processArticle(article, config, db, tokenizer, 1, jishoLookup, attemptedBaseForms, fb => {
        if (fallbackPairs.length < config.max_words_per_run) fallbackPairs.push({ article, record: fb, feedName: stub.feedName });
      });
      // Re-check the cap here (not just at the top of the loop): other workers may
      // have finished concurrently while this one was scraping/looking up, and
      // without this guard the run could overshoot by up to fetch_concurrency - 1.
      if (record) {
        if (collectedPairs.length < config.max_words_per_run) {
          collectedPairs.push({ article, record, feedName: stub.feedName });
        } else {
          console.log(`[pipeline] ✗ ${record.word}【${record.reading}】 discarded — already reached ${config.max_words_per_run} word(s)`);
        }
      }
    }
  }

  await Promise.all(
    Array.from({ length: config.fetch_concurrency }, () => worker())
  );

  if (collectedPairs.length < config.max_words_per_run && fallbackPairs.length > 0) {
    const fill = fallbackPairs.slice(0, config.max_words_per_run - collectedPairs.length);
    console.log(`[pipeline] Only ${collectedPairs.length} "${config.level}" word(s); filling with ${fill.length} "${config.fallback_level}" word(s)`);
    for (const p of fill) {
      console.log(`[pipeline] ✓ ${p.record.word}【${p.record.reading}】 ${p.record.jlptLevel} (${p.record.pos}) [fallback]`);
      collectedPairs.push(p);
    }
  }

  const usedSources = collectedPairs.map(p => p.feedName);

  if (collectedPairs.length === 0) {
    console.warn('[pipeline] No new words found. All candidates may already be in the database.');
    // Still publish the day's review word, so the day isn't blank.
    const reviewRecord = db.pickReviewWord();
    if (!reviewRecord) {
      db.close();
      return { wordsCollected: 0, outputPaths: { json: '', markdown: '', html: '' } };
    }
    console.log(`[pipeline] ↺ Review: ${reviewRecord.word}【${reviewRecord.reading}】 (review-only day)`);
    console.log('[pipeline] Writing outputs...');
    const outputPaths = writeRunOutputs([], date, config, 'auto', reviewRecord);
    db.markReviewed(reviewRecord.word, reviewRecord.reading, date);
    db.logRun(date, 0, []);
    db.close();
    return { wordsCollected: 0, outputPaths };
  }

  // Augment examples by searching all collected articles for each word
  console.log('[pipeline] Searching collected articles for additional examples...');
  for (const { record } of collectedPairs) {
    if (record.examples.length >= config.max_examples_per_word) {
      console.log(`[pipeline]   ${record.word}: already has ${record.examples.length} example(s), skipping`);
      continue;
    }
    const seen = new Set(record.examples.map(e => e.plain));
    const before = record.examples.length;
    for (const { article } of collectedPairs) {
      if (record.examples.length >= config.max_examples_per_word) break;
      if (article.url === record.sourceUrl) continue;
      const additional = findExamples(
        article.text,
        record.word,
        record.word,
        article.url,
        tokenizer,
        article.archivalText,
        config.max_examples_per_word - record.examples.length
      );
      for (const ex of additional) {
        if (!seen.has(ex.plain)) {
          seen.add(ex.plain);
          record.examples.push(ex);
          if (record.examples.length >= config.max_examples_per_word) break;
        }
      }
    }
    const added = record.examples.length - before;
    console.log(`[pipeline]   ${record.word}: ${before} → ${record.examples.length} example(s)${added === 0 ? ' (no new matches)' : ''}`);
  }

  const collectedWords = collectedPairs.map(p => p.record);

  console.log(`[pipeline] Collected ${collectedWords.length} word(s). Generating audio...`);

  const htmlDir = path.resolve(process.cwd(), config.output.html);
  await enrichRecords(collectedWords, config, htmlDir, date);

  // Resurface one previously-taught word for review. It already has audio and a
  // translation from when it was first taught, so it skips enrichRecords entirely.
  const reviewRecord = db.pickReviewWord();
  if (reviewRecord) {
    console.log(`[pipeline] ↺ Review: ${reviewRecord.word}【${reviewRecord.reading}】`);
  }

  console.log('[pipeline] Writing outputs...');
  const outputPaths = writeRunOutputs(collectedWords, date, config, 'auto', reviewRecord);

  for (const record of collectedWords) db.markSeen(record);
  if (reviewRecord) db.markReviewed(reviewRecord.word, reviewRecord.reading, date);
  db.logRun(date, collectedWords.length, [...new Set(usedSources)]);
  db.close();

  return { wordsCollected: collectedWords.length, outputPaths };
}

// ── Mode 1: search all feeds for a specific word ──────────

/**
 * Search all feed articles (each at most once) for any surface form of the given
 * Japanese word (matched by tokenizer base form). Produces a 1-word manual digest.
 */
export async function runWordPipeline(
  targetWord: string,
  config: AppConfig,
  feeds: FeedSource[],
  date: string
): Promise<PipelineResult> {
  const db = new WordDatabase(config.database.path);
  const tokenizer = await getTokenizer();

  console.log(`[pipeline] Searching for "${targetWord}" across all feeds...`);

  const allArticles = await fetchAllArticles(feeds);

  let record: WordRecord | null = null;

  for (const { article } of allArticles) {
    const candidates = extractCandidates(article.text, tokenizer, config.min_word_length);
    const match = candidates.find(c => c.baseForm === targetWord || c.surface === targetWord);
    if (!match) continue;

    const dictResult = await lookupWord(match.baseForm, config.jisho_delay_ms, db.lookupCache());
    if (!dictResult) continue;

    const examples = findExamples(
      article.text,
      match.surface,
      dictResult.word,
      article.url,
      tokenizer,
      article.archivalText,
      config.max_examples_per_word
    );
    if (examples.length === 0) continue;

    record = {
      word: dictResult.word,
      reading: dictResult.reading,
      pos: dictResult.pos,
      definition: dictResult.definition,
      altDefinitions: dictResult.altDefinitions,
      examples,
      sourceUrl: article.url,
      domain: article.domain,
      jlptLevel: dictResult.jlptLevel,
      date: new Date().toLocaleDateString('en-CA'),
    };

    console.log(`[pipeline] ✓ ${record.word}【${record.reading}】 ${record.jlptLevel} (${record.pos})`);
    break;
  }

  if (!record) {
    console.log(`\n  "${targetWord}" not found in any article.\n`);
    db.close();
    return { wordsCollected: 0, outputPaths: { json: '', markdown: '', html: '' } };
  }

  const htmlDir = path.resolve(process.cwd(), config.output.html);
  await enrichRecords([record], config, htmlDir, date);

  const outputPaths = writeRunOutputs([record], date, config, 'manual');

  db.markSeen(record);
  db.logRun(date, 1, [record.domain]);
  db.close();

  return { wordsCollected: 1, outputPaths };
}

// ── Mode 2: restrict to a named source ───────────────────

/**
 * Select one word from a specific named source in sources.yaml.
 * Produces a 1-word manual digest.
 */
export async function runSourcePipeline(
  sourceName: string,
  config: AppConfig,
  feeds: FeedSource[],
  date: string
): Promise<PipelineResult> {
  const source = feeds.find(f => f.name === sourceName);
  if (!source) {
    throw new Error(`Source "${sourceName}" not found in sources.yaml. Available: ${feeds.map(f => f.name).join(', ')}`);
  }

  const db = new WordDatabase(config.database.path);
  const tokenizer = await getTokenizer();

  console.log(`[pipeline] Selecting word from source "${sourceName}"...`);

  const articles = await fetchFeedArticles(source);
  shuffle(articles);

  let record: WordRecord | null = null;

  for (const article of articles) {
    const words = await processArticle(article, config, db, tokenizer, 1);
    if (words.length > 0) {
      record = words[0];
      break;
    }
  }

  if (!record) {
    console.log(`\n  No suitable word found in source "${sourceName}".\n`);
    db.close();
    return { wordsCollected: 0, outputPaths: { json: '', markdown: '', html: '' } };
  }

  const htmlDir = path.resolve(process.cwd(), config.output.html);
  await enrichRecords([record], config, htmlDir, date);

  const outputPaths = writeRunOutputs([record], date, config, 'manual');

  db.markSeen(record);
  db.logRun(date, 1, [source.name]);
  db.close();

  return { wordsCollected: 1, outputPaths };
}

// ── Mode 3: single article by URL ────────────────────────

/**
 * Fetch a specific article URL (not necessarily in sources.yaml) and select one word from it.
 * Produces a 1-word manual digest.
 */
export async function runUrlPipeline(
  url: string,
  config: AppConfig,
  date: string
): Promise<PipelineResult> {
  const db = new WordDatabase(config.database.path);
  const tokenizer = await getTokenizer();

  console.log(`[pipeline] Fetching article: ${url}`);

  const { text, archivalText } = await scrapeArticleText(url);
  if (!text || text.trim().length < 50) {
    db.close();
    throw new Error(`Could not extract usable text from ${url}`);
  }

  let domain = url;
  try { domain = new URL(url).hostname; } catch { /* keep full url as fallback */ }

  const article: ArticleContent = { url, title: '', domain, text, archivalText };
  const words = await processArticle(article, config, db, tokenizer, 1);

  if (words.length === 0) {
    console.log('\n  No suitable word found in this article.\n');
    db.close();
    return { wordsCollected: 0, outputPaths: { json: '', markdown: '', html: '' } };
  }

  const [record] = words;

  const htmlDir = path.resolve(process.cwd(), config.output.html);
  await enrichRecords([record], config, htmlDir, date);

  const outputPaths = writeRunOutputs([record], date, config, 'manual');

  db.markSeen(record);
  db.logRun(date, 1, [domain]);
  db.close();

  return { wordsCollected: 1, outputPaths };
}
