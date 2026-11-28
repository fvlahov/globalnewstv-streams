// Builds docs/news.json from the RSS/Atom/RDF feeds in feeds.json. No dependencies: feeds are parsed
// with a small tolerant extractor, which is enough for news feeds and never throws on bad markup.
//
// Only the headline, a short plain-text summary, the image URL and the link are kept. The app shows
// those and always opens the original article on the publisher's site.

import { createHash } from 'node:crypto';

export const NEWS_DEFAULTS = {
  maxPerFeed: 20,
  // Older articles are dropped (feeds like Index.hr list days of items).
  maxAgeHours: 48,
  // A feed that fails keeps its previous articles for this long.
  keepOnFailureHours: 24,
  summaryLength: 280,
  timeoutMs: 15_000,
  concurrency: 8,
};

export const USER_AGENT = 'GlobalNewsTV-feeds/1.0 (+https://fvlahov.github.io/globalnewstv-streams/)';

export function validateFeeds(feeds) {
  if (!Array.isArray(feeds)) throw new Error('feeds.json must be an array');
  const seen = new Set();
  for (const f of feeds) {
    if (!/^[a-z0-9-]+$/.test(f?.id ?? '')) throw new Error(`Invalid feed id: ${f?.id}`);
    if (seen.has(f.id)) throw new Error(`Duplicate feed id: ${f.id}`);
    seen.add(f.id);
    for (const key of ['name', 'url', 'country', 'language', 'category']) {
      if (!f[key]) throw new Error(`Feed ${f.id} is missing "${key}"`);
    }
    if (!/^https:\/\//.test(f.url)) throw new Error(`Feed ${f.id} must use https`);
  }
  return feeds;
}

// ---------------------------------------------------------------------------------------------
// Text helpers

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
  copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', deg: '°',
};

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return match;
      }
    }
    return NAMED_ENTITIES[code.toLowerCase()] ?? match;
  });
}

const stripCdata = (text) => text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');

/** Raw inner content of an element (CDATA unwrapped, entities still encoded unless it was CDATA). */
function inner(xml, names) {
  for (const name of names) {
    const re = new RegExp(`<${escapeRe(name)}(?:\\s[^>]*)?>([\\s\\S]*?)</${escapeRe(name)}>`, 'i');
    const m = xml.match(re);
    if (m && m[1].trim()) return m[1];
  }
  return null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Text of an element: CDATA unwrapped and entities decoded. */
function text(xml, names) {
  const raw = inner(xml, names);
  if (raw == null) return null;
  // Outside CDATA the content is entity-encoded; inside it is literal.
  const parts = raw.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/);
  return parts
    .map((p) => (p.startsWith('<![CDATA[') ? stripCdata(p) : decodeEntities(p)))
    .join('')
    .trim();
}

/** Turns an HTML fragment into one line of plain text. */
export function toPlainText(html) {
  if (!html) return '';
  let t = html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    // Block-level tags separate words; inline ones (<b>, <a>) must not add a space before punctuation.
    .replace(/<\/?(br|p|div|li|ul|ol|h\d|tr|td|table|figure|figcaption|blockquote|img)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  // Some feeds double-encode HTML (&lt;p&gt;), which only shows up after the first decode.
  t = decodeEntities(t);
  if (/<[a-z/][^>]*>/i.test(t)) t = decodeEntities(t.replace(/<[^>]+>/g, ' '));
  return t.replace(/\s+/g, ' ').trim();
}

export function truncateAtWord(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, '') + '…';
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${escapeRe(name)}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3]).trim() : null;
}

const tags = (xml, name) => xml.match(new RegExp(`<${escapeRe(name)}\\b[^>]*>`, 'gi')) ?? [];

const isHttpUrl = (u) => typeof u === 'string' && /^https?:\/\/[^\s]+$/i.test(u);

// ---------------------------------------------------------------------------------------------
// Parsing

function itemLink(item) {
  // Atom: <link href="…" rel="alternate"/>; prefer alternate (or no rel) over self/enclosure.
  const atomLinks = tags(item, 'link').filter((t) => attr(t, 'href'));
  const alternate = atomLinks.find((t) => (attr(t, 'rel') ?? 'alternate') === 'alternate');
  if (alternate) return attr(alternate, 'href');
  const rss = text(item, ['link']);
  if (isHttpUrl(rss)) return rss;
  const guid = text(item, ['guid', 'id']);
  return isHttpUrl(guid) ? guid : null;
}

function itemImage(item) {
  const candidates = [];
  for (const t of [...tags(item, 'media:content'), ...tags(item, 'media:thumbnail')]) {
    const url = attr(t, 'url');
    const type = attr(t, 'type') ?? '';
    const medium = attr(t, 'medium') ?? '';
    const looksLikeImage =
      medium === 'image' || type.startsWith('image/') || t.startsWith('<media:thumbnail') ||
      /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url ?? '');
    if (url && looksLikeImage) candidates.push({ url, width: Number(attr(t, 'width')) || 0 });
  }
  for (const t of tags(item, 'enclosure')) {
    const url = attr(t, 'url');
    if (url && (attr(t, 'type') ?? '').startsWith('image/')) candidates.push({ url, width: 0 });
  }
  const itunes = tags(item, 'itunes:image').map((t) => attr(t, 'href')).find(Boolean);
  if (itunes) candidates.push({ url: itunes, width: 0 });

  // Prefer the largest declared size, but nothing absurdly large for a list card.
  candidates.sort((a, b) => score(b.width) - score(a.width));
  let url = candidates.map((c) => c.url).find(isHttpUrl);

  if (!url) {
    // Fall back to the first <img> inside the description/content.
    const html = [text(item, ['content:encoded']), text(item, ['description', 'summary', 'content'])].join(' ');
    const img = html.match(/<img\b[^>]*>/i);
    if (img) url = attr(img[0], 'src');
  }
  if (!isHttpUrl(url)) return null;
  // iOS blocks plain http (App Transport Security); most CDNs serve the same path over https.
  return upgradeImageSize(url.replace(/^http:\/\//i, 'https://'));
}

// BBC feeds point at 240 px thumbnails; the same image exists at 800 px.
const upgradeImageSize = (url) => url.replace(/^(https:\/\/ichef\.bbci\.co\.uk\/(?:ace\/)?(?:ws|standard)\/)(\d+)\//, (m, prefix, w) => (Number(w) < 800 ? `${prefix}800/` : m));

const score = (width) => (width === 0 ? 1 : width > 1600 ? 2 : width + 10);

function itemDate(item) {
  const raw = text(item, ['pubDate', 'published', 'dc:date', 'updated', 'a10:updated']);
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Strips tracking parameters so the same story from two feeds (or two runs) has the same id. */
export function canonicalUrl(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|at_|ito$|cmpid$|ns_|xtor$|fbclid$|ocid$|traffic_source$|ref$)/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

export const articleId = (url) => createHash('sha1').update(canonicalUrl(url)).digest('hex').slice(0, 16);

/** Parses one feed document into articles (newest first). Never throws on malformed items. */
export function parseFeed(xml, feed, { now = new Date(), ...options } = {}) {
  const o = { ...NEWS_DEFAULTS, ...options };
  const items = xml.match(/<(item|entry)\b[^>]*>[\s\S]*?<\/\1>/gi) ?? [];
  const minTime = now.getTime() - o.maxAgeHours * 3_600_000;
  const maxTime = now.getTime() + 3_600_000; // tolerate small clock skew, drop far-future dates

  const articles = [];
  for (const item of items) {
    const title = toPlainText(text(item, ['title']) ?? '');
    const link = itemLink(item);
    if (!title || !isHttpUrl(link)) continue;
    const publishedAt = itemDate(item);
    if (publishedAt) {
      const t = Date.parse(publishedAt);
      if (t < minTime || t > maxTime) continue;
    }
    const summaryHtml = text(item, ['description', 'summary', 'content:encoded', 'content']) ?? '';
    let summary = truncateAtWord(toPlainText(summaryHtml), o.summaryLength);
    if (summary === title) summary = '';
    const url = canonicalUrl(link);
    articles.push({
      id: articleId(url),
      feedId: feed.id,
      source: feed.name,
      title,
      summary: summary || null,
      url,
      imageUrl: itemImage(item),
      publishedAt,
      language: feed.language,
      country: feed.country,
      category: feed.category,
      channelId: feed.channelId ?? null,
    });
  }

  // Undated items keep their feed order after the dated ones.
  return articles
    .map((a, i) => ({ a, i }))
    .sort((x, y) => compareDates(x.a, y.a) || x.i - y.i)
    .map(({ a }) => a)
    .slice(0, o.maxPerFeed);
}

const compareDates = (a, b) => (Date.parse(b.publishedAt ?? '') || 0) - (Date.parse(a.publishedAt ?? '') || 0);

// ---------------------------------------------------------------------------------------------
// Fetching

/** Decodes the body using the XML declaration's encoding (some feeds are not UTF-8). */
export function decodeBody(bytes, contentType = '') {
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 200));
  const declared =
    head.match(/<\?xml[^>]*encoding=["']([\w-]+)["']/i)?.[1] ?? contentType.match(/charset=([\w-]+)/i)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(declared).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

export async function fetchFeed(feed, { fetchImpl = fetch, timeoutMs = NEWS_DEFAULTS.timeoutMs } = {}) {
  const res = await fetchImpl(feed.url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return decodeBody(new Uint8Array(await res.arrayBuffer()), res.headers.get('content-type') ?? '');
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Fetches every feed and merges the results. A feed that fails (or returns nothing) keeps its
 * previous articles for `keepOnFailureHours`, so one bad run never empties a source.
 */
export async function buildNews({ feeds, previous = [], fetchImpl = fetch, now = new Date(), log = () => {}, ...options }) {
  const o = { ...NEWS_DEFAULTS, ...options };
  const report = { ok: [], failed: [] };

  const perFeed = await mapLimit(feeds, o.concurrency, async (feed) => {
    try {
      const xml = await fetchFeed(feed, { fetchImpl, timeoutMs: o.timeoutMs });
      const articles = parseFeed(xml, feed, { now, ...o });
      if (articles.length === 0) throw new Error('no articles');
      report.ok.push(feed.id);
      return articles;
    } catch (e) {
      report.failed.push(feed.id);
      log(`warn: ${feed.id} failed: ${e.message}`);
      const keepAfter = now.getTime() - o.keepOnFailureHours * 3_600_000;
      return previous
        .filter((a) => a.feedId === feed.id)
        .filter((a) => !a.publishedAt || Date.parse(a.publishedAt) >= keepAfter)
        // Keep the feed's current settings (name, language, channel) on kept articles.
        .map((a) => ({ ...a, source: feed.name, language: feed.language, country: feed.country, category: feed.category, channelId: feed.channelId ?? null }));
    }
  });

  // The same story can appear in two feeds of one publisher; keep the first (feeds.json order).
  const seen = new Set();
  const articles = perFeed
    .flat()
    .filter((a) => (seen.has(a.id) ? false : seen.add(a.id)))
    .sort(compareDates);

  return { articles, report };
}

/** Rewrite when the article list changed, or periodically so the file never looks stale. */
export function shouldWriteNews(previousDoc, articles, now, maxAgeHours) {
  if (!previousDoc || !Array.isArray(previousDoc.articles)) return true;
  if (JSON.stringify(previousDoc.articles) !== JSON.stringify(articles)) return true;
  const ageHours = (now - Date.parse(previousDoc.generatedAt)) / 3_600_000;
  return !(ageHours < maxAgeHours);
}
