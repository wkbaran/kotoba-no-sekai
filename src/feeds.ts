import type { FeedSource, ArticleContent, ArticleStub } from './types.js';
import { listRssFeedItems, stripHtml } from './rss.js';
import { listJsonFeedItems } from './json-feed.js';
import { scrapeArticleText, extractArchivalText, type ScrapedArticle } from './scraper.js';

export { shuffle, stripHtml } from './rss.js';

/**
 * Fetch articles from a feed source with their full text. Goes through
 * listFeedItems, so the feed's selector, max_age_days and always_scrape apply.
 */
export async function fetchFeedArticles(source: FeedSource): Promise<ArticleContent[]> {
  const articles: ArticleContent[] = [];
  for (const stub of await listFeedItems(source)) {
    const { text, archivalText } = await resolveArticleText(stub);
    if (text.trim().length < 50) continue;
    articles.push({ url: stub.url, title: stub.title, domain: stub.domain, text, archivalText });
  }
  return articles;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * List article stubs (metadata only, no scraping) from a feed source, applying
 * the feed's max_age_days, always_scrape and selector settings.
 */
export async function listFeedItems(source: FeedSource): Promise<ArticleStub[]> {
  let stubs = await listStubs(source);
  if (source.max_age_days != null) {
    const cutoff = Date.now() - source.max_age_days * DAY_MS;
    const fresh = stubs.filter(s => s.publishedAt >= cutoff);
    if (fresh.length < stubs.length) {
      console.log(`[feeds] ${source.name}: skipping ${stubs.length - fresh.length} item(s) older than ${source.max_age_days} days`);
    }
    stubs = fresh;
  }
  if (source.always_scrape) stubs = stubs.map(({ inlineText: _, ...s }) => s);
  if (source.selector) stubs = stubs.map(s => ({ ...s, selector: source.selector }));
  return stubs;
}

function listStubs(source: FeedSource): Promise<ArticleStub[]> {
  switch (source.type) {
    case 'json':
      return listJsonFeedItems(source);
    case 'rss':
    case undefined:
      return listRssFeedItems(source);
    default:
      console.warn(`[feeds] ${source.name}: unknown feed type "${source.type}", skipping`);
      return Promise.resolve([]);
  }
}

/**
 * Resolve an article stub's full text: use the feed's inline content when long
 * enough, otherwise scrape the article page. Mirrors fetchRssFeedArticles's
 * inline-vs-scrape threshold, just deferred until the stub is actually needed.
 */
export async function resolveArticleText(stub: ArticleStub): Promise<ScrapedArticle> {
  if (stub.inlineText && stub.inlineText.length > 200) {
    return {
      text: stripHtml(stub.inlineText),
      archivalText: extractArchivalText(stub.inlineText),
    };
  }
  return scrapeArticleText(stub.url, stub.selector);
}
