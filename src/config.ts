import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';
import type { AppConfig, FeedSource, SourcesConfig } from './types.js';

const DEFAULTS: AppConfig = {
  level: 'beginner',
  max_words_per_run: 4,
  max_examples_per_word: 2,
  min_word_length: 2,
  jisho_delay_ms: 1250,
  fetch_concurrency: 3,
  output: {
    json: 'output/data',
    html: 'output/web',
    markdown: 'output/web',
  },
  database: {
    path: 'output/kotoba.db',
  },
  tts: {
    provider: 'auto',
    openai: {
      voice: 'alloy',
      model: 'tts-1',
    },
    elevenlabs: {
      voice_id: 'pFZP5JQG7iQjIQuC4Bku', // "Lily" — multilingual v2 capable
      model_id: 'eleven_multilingual_v2',
    },
  },
  translation: {
    provider: 'auto',
    ollama: {
      url: 'http://localhost:11434',
      model: 'translategemma:27b',
    },
    google: {},
  },
};

function resolvePath(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

export function loadConfig(configPath = 'config.yaml'): AppConfig {
  const fullPath = resolvePath(configPath);

  if (!fs.existsSync(fullPath)) {
    console.warn(`[config] ${fullPath} not found — using defaults`);
    const config = structuredClone(DEFAULTS);
    applyEnvOverrides(config);
    return config;
  }

  const raw = yaml.load(fs.readFileSync(fullPath, 'utf8')) as Partial<AppConfig>;

  const config: AppConfig = {
    ...DEFAULTS,
    ...raw,
    output: { ...DEFAULTS.output, ...(raw.output ?? {}) },
    database: { ...DEFAULTS.database, ...(raw.database ?? {}) },
    tts: {
      ...DEFAULTS.tts,
      ...(raw.tts ?? {}),
      openai: { ...DEFAULTS.tts.openai, ...(raw.tts?.openai ?? {}) },
      elevenlabs: { ...DEFAULTS.tts.elevenlabs, ...(raw.tts?.elevenlabs ?? {}) },
    },
    translation: {
      ...DEFAULTS.translation,
      ...(raw.translation ?? {}),
      ollama: { ...DEFAULTS.translation.ollama, ...(raw.translation?.ollama ?? {}) },
      google: {},
    },
    publish: raw.publish,
  };

  applyEnvOverrides(config);

  const validLevels = ['beginner', 'intermediate', 'advanced', 'all'];
  if (!validLevels.includes(config.level)) {
    throw new Error(`Invalid level "${config.level}". Must be one of: ${validLevels.join(', ')}`);
  }
  if (config.fallback_level != null && !validLevels.includes(config.fallback_level)) {
    throw new Error(`Invalid fallback_level "${config.fallback_level}". Must be one of: ${validLevels.join(', ')}`);
  }

  return config;
}

/**
 * Environment variables take precedence over config.yaml so the LLM endpoint
 * can be set per-deployment (e.g. in Docker) without editing the file.
 * OLLAMA_API_KEY is read at request time in translation.ts.
 */
function applyEnvOverrides(config: AppConfig): void {
  const host = process.env.OLLAMA_HOST?.trim();
  if (host) {
    // Accept bare "host:port" the way the Ollama CLI does.
    const url = /^https?:\/\//i.test(host) ? host : `http://${host}`;
    config.translation.ollama.url = url.replace(/\/+$/, '');
  }
  const model = process.env.OLLAMA_MODEL?.trim();
  if (model) config.translation.ollama.model = model;
}

export function loadSources(sourcesPath = 'sources.yaml'): FeedSource[] {
  const fullPath = resolvePath(sourcesPath);

  if (!fs.existsSync(fullPath)) {
    throw new Error(`sources.yaml not found at ${fullPath}. Please create it to define your RSS feeds.`);
  }

  const raw = yaml.load(fs.readFileSync(fullPath, 'utf8')) as SourcesConfig;

  if (!raw.feeds || !Array.isArray(raw.feeds)) {
    throw new Error('sources.yaml must contain a "feeds" array.');
  }

  const feeds = raw.feeds.filter(f => f.enabled !== false);

  if (feeds.length === 0) {
    throw new Error('No enabled feeds found in sources.yaml.');
  }

  return feeds;
}

export function ensureOutputDirs(config: AppConfig): void {
  for (const dir of [config.output.json, config.output.html, config.output.markdown]) {
    const resolved = resolvePath(dir);
    fs.mkdirSync(resolved, { recursive: true });
  }

  // Ensure DB parent dir exists
  const dbDir = path.dirname(resolvePath(config.database.path));
  fs.mkdirSync(dbDir, { recursive: true });

  // Ensure audio dir exists inside html output dir
  fs.mkdirSync(path.join(resolvePath(config.output.html), 'audio'), { recursive: true });
}

export function resolveOutputPath(dir: string, filename: string): string {
  return path.join(resolvePath(dir), filename);
}

/**
 * Returns a unique slug for this run's output files.
 * If digest-YYYY-MM-DD.html already exists, appends -2, -3, etc.
 */
export function resolveRunSlug(date: string, htmlOutputDir: string): string {
  const dir = resolvePath(htmlOutputDir);
  if (!fs.existsSync(path.join(dir, `digest-${date}.html`))) return date;
  let n = 2;
  while (fs.existsSync(path.join(dir, `digest-${date}-${n}.html`))) n++;
  return `${date}-${n}`;
}
