import RSSParser from 'rss-parser';
import type { FeedSource, ArticleContent, ArticleStub } from './types.js';
import { scrapeArticleText, extractArchivalText } from './scraper.js';

type FeedItem = {
  title?: string;
  link?: string;
  contentEncoded?: string;
  content?: string;
  contentSnippet?: string;
  summary?: string;
};

const parser = new RSSParser<Record<string, unknown>, FeedItem>({
  customFields: {
    item: [['content:encoded', 'contentEncoded']],
  },
  timeout: 15000,
});

/** Shuffle an array in-place (Fisher-Yates). */
export function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * Fetch all articles from a single feed and return them as ArticleContent.
 * Falls back gracefully: tries contentEncoded → content → description,
 * then optionally fetches the full article page.
 */
export async function fetchRssFeedArticles(source: FeedSource): Promise<ArticleContent[]> {
  console.log(`[rss] Fetching ${source.name} (${source.url})`);

  let feed: Awaited<ReturnType<typeof parser.parseURL>>;
  try {
    feed = await parser.parseURL(source.url);
  } catch (err) {
    console.warn(`[rss] Failed to fetch ${source.name}: ${(err as Error).message}`);
    return [];
  }

  const articles: ArticleContent[] = [];

  for (const item of feed.items ?? []) {
    const url = item.link ?? '';
    if (!url) continue;

    // Prefer full article HTML embedded in the feed
    const inlineHtml = item.contentEncoded ?? item.content ?? '';
    let text = '';
    let archivalText = '';

    if (inlineHtml.length > 200) {
      text = stripHtml(inlineHtml);
      archivalText = extractArchivalText(inlineHtml);
    } else {
      // Fetch the actual article page
      ({ text, archivalText } = await scrapeArticleText(url, source.selector));
    }

    if (text.trim().length < 50) continue;

    articles.push({
      url,
      title: item.title ?? '',
      domain: source.domain,
      text,
      archivalText,
    });
  }

  console.log(`[rss] ${source.name}: ${articles.length} articles`);
  return articles;
}

/**
 * List articles from a feed as lightweight stubs, without fetching full article
 * text. Lets the caller sort/select by date and feed before paying for a scrape.
 */
export async function listRssFeedItems(source: FeedSource): Promise<ArticleStub[]> {
  console.log(`[rss] Listing ${source.name} (${source.url})`);

  let feed: Awaited<ReturnType<typeof parser.parseURL>>;
  try {
    feed = await parser.parseURL(source.url);
  } catch (err) {
    console.warn(`[rss] Failed to fetch ${source.name}: ${(err as Error).message}`);
    return [];
  }

  const stubs: ArticleStub[] = [];

  for (const item of feed.items ?? []) {
    const url = item.link ?? '';
    if (!url) continue;

    stubs.push({
      url,
      title: item.title ?? '',
      domain: source.domain,
      feedName: source.name,
      publishedAt: parseDate(item.isoDate ?? item.pubDate),
      inlineText: item.contentEncoded ?? item.content ?? undefined,
    });
  }

  console.log(`[rss] ${source.name}: ${stubs.length} articles`);
  return stubs;
}

/** Parse a date string to epoch ms, returning 0 if missing or unparseable. */
export function parseDate(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

/** Strip HTML tags and decode common entities. */
export function stripHtml(html: string): string {
  // Block-level tags become paragraph breaks so sentences don't cross block boundaries
  const BLOCK_TAG_RE = /<\/?(p|div|article|section|h[1-6]|li|ul|ol|blockquote|table|tr|td|th|dt|dd|pre)[^>]*>/gi;
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    // Furigana: drop the reading entirely and unwrap <ruby> to '' (not a space),
    // so e.g. <ruby>鹿児島県<rt>かごしまけん</rt></ruby> becomes 鹿児島県, not
    // "鹿児島県かごしまけん" (concatenated) or " 鹿児島県 " (spurious spaces).
    .replace(/<rt[^>]*>[\s\S]*?<\/rt>/gi, '')
    .replace(/<rp[^>]*>[\s\S]*?<\/rp>/gi, '')
    .replace(/<\/?ruby[^>]*>/gi, '')
    .replace(BLOCK_TAG_RE, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
