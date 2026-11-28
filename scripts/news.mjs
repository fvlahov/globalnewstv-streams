#!/usr/bin/env node
// Usage: node scripts/news.mjs [--dry-run]
// Fetches the feeds in feeds.json and writes docs/news.json. Needs no API key.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { buildNews, shouldWriteNews, validateFeeds } from './news-lib.mjs';

const OUT_FILE = process.env.NEWS_OUT_FILE ?? 'docs/news.json';
const MAX_AGE_HOURS = Number(process.env.MAX_AGE_HOURS ?? 6);
const dryRun = process.argv.includes('--dry-run');

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' || e instanceof SyntaxError) return fallback;
    throw e;
  }
}

const now = new Date();
const feeds = validateFeeds(JSON.parse(await readFile('feeds.json', 'utf8')));
const previousDoc = await readJson(OUT_FILE, null);

const { articles, report } = await buildNews({
  feeds,
  previous: previousDoc?.articles ?? [],
  now,
  log: console.warn,
});

console.log(`${articles.length} articles, ${report.ok.length}/${feeds.length} feeds ok`);
if (report.failed.length) console.log(`Failed (previous articles kept): ${report.failed.join(', ')}`);

// Never replace a good file with an empty one (e.g. the runner lost its network).
if (articles.length === 0) {
  console.error('No articles at all, not writing');
  process.exit(1);
}

if (dryRun) {
  for (const feed of feeds) {
    const list = articles.filter((a) => a.feedId === feed.id);
    const withImage = list.filter((a) => a.imageUrl).length;
    console.log(`${feed.id.padEnd(16)} ${String(list.length).padStart(3)} articles, ${withImage} with image`);
  }
  console.log('--dry-run: nothing written');
  process.exit(0);
}

if (shouldWriteNews(previousDoc, articles, now, MAX_AGE_HOURS)) {
  await mkdir(dirname(OUT_FILE), { recursive: true });
  // Compact: the file is downloaded on every app refresh.
  await writeFile(OUT_FILE, JSON.stringify({ version: 1, generatedAt: now.toISOString(), articles }) + '\n');
  console.log(`Wrote ${OUT_FILE}`);
} else {
  console.log(`${OUT_FILE} unchanged`);
}
