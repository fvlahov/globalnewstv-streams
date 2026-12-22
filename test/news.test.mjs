import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  articleId,
  buildNews,
  canonicalUrl,
  decodeBody,
  decodeEntities,
  parseFeed,
  shouldWriteNews,
  toPlainText,
  truncateAtWord,
  validateFeeds,
} from '../scripts/news-lib.mjs';

const NOW = new Date('2026-11-28T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toUTCString();

const feed = (over = {}) => ({
  id: 'test', name: 'Test News', url: 'https://example.com/rss', country: 'GB', language: 'en', category: 'general',
  ...over,
});

const rss = (items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>Channel</title><link>https://example.com/</link>${items}</channel></rss>`;

const item = ({ title = 'Headline', link = 'https://example.com/a', date = hoursAgo(1), extra = '' } = {}) =>
  `<item><title>${title}</title><link>${link}</link><pubDate>${date}</pubDate>${extra}</item>`;

describe('validateFeeds', () => {
  it('accepts the real feeds.json', () => {
    validateFeeds(JSON.parse(readFileSync(new URL('../feeds.json', import.meta.url), 'utf8')));
  });
  it('rejects duplicates, missing fields and plain http', () => {
    assert.throws(() => validateFeeds([feed(), feed()]), /Duplicate/);
    assert.throws(() => validateFeeds([feed({ language: '' })]), /language/);
    assert.throws(() => validateFeeds([feed({ url: 'http://example.com' })]), /https/);
    assert.throws(() => validateFeeds([feed({ maxAgeHours: 0 })]), /maxAgeHours/);
    assert.throws(() => validateFeeds([feed({ exclude: '(' })]));
  });
});

describe('text helpers', () => {
  it('decodes named and numeric entities', () => {
    assert.equal(decodeEntities('Tom &amp; Jerry &#8217;s &#x2014; &hellip;'), 'Tom & Jerry ’s — …');
  });
  it('strips HTML, including double-encoded HTML', () => {
    assert.equal(toPlainText('<p>Hello <b>world</b></p><p>again</p>'), 'Hello world again');
    assert.equal(toPlainText('&lt;p&gt;Encoded &amp;amp; twice&lt;/p&gt;'), 'Encoded & twice');
  });
  it('truncates at a word boundary', () => {
    assert.equal(truncateAtWord('one two three four five six', 16), 'one two three…');
    assert.equal(truncateAtWord('short', 12), 'short');
  });
  it('removes tracking parameters from URLs', () => {
    assert.equal(canonicalUrl('https://x.com/a?id=1&utm_source=rss&at_medium=feed#top'), 'https://x.com/a?id=1');
    assert.equal(articleId('https://x.com/a?utm_source=rss'), articleId('https://x.com/a'));
  });
  it('honours the declared XML encoding', () => {
    const bytes = new Uint8Array([...Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><t>'), 0xe9, ...Buffer.from('</t>')]);
    assert.match(decodeBody(bytes), /<t>é<\/t>/);
  });
});

describe('parseFeed', () => {
  it('parses RSS items with CDATA and HTML descriptions, and leaves images out', () => {
    const xml = rss(
      item({
        title: '<![CDATA[Big <news> today]]>',
        extra:
          '<description><![CDATA[<p>The <b>summary</b>.</p>]]></description>' +
          '<media:content url="https://img.example.com/small.jpg" width="240" medium="image"/>' +
          '<media:content url="https://img.example.com/big.jpg" width="1024" medium="image"/>',
      }),
    );
    const [a] = parseFeed(xml, feed({ channelId: 'UCx' }), { now: NOW });
    assert.equal(a.title, 'Big today');
    assert.equal(a.summary, 'The summary.');
    assert.equal(a.imageUrl, null);
    assert.equal(a.url, 'https://example.com/a');
    assert.equal(a.source, 'Test News');
    assert.equal(a.channelId, 'UCx');
    assert.equal(a.publishedAt, new Date(Date.parse(hoursAgo(1))).toISOString());
  });

  it('parses Atom entries', () => {
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry>
      <title type="html">Atom &amp;amp; title</title>
      <link rel="self" href="https://example.com/self"/><link rel="alternate" href="https://example.com/story"/>
      <published>${new Date(NOW - 3_600_000).toISOString()}</published>
      <summary>Short</summary></entry></feed>`;
    const [a] = parseFeed(xml, feed(), { now: NOW });
    assert.equal(a.title, 'Atom & title');
    assert.equal(a.url, 'https://example.com/story');
    assert.equal(a.summary, 'Short');
  });

  it('names the author first when the licence asks for it, and skips items without one', () => {
    const xml = rss(
      item({ extra: '<dc:creator><![CDATA[Ana Horvat]]></dc:creator><description>Text</description>' }) +
        item({ title: 'No author', link: 'https://example.com/b' }),
    );
    const articles = parseFeed(xml, feed({ creditAuthor: true }), { now: NOW });
    assert.deepEqual(articles.map((a) => a.summary), ['Ana Horvat – Text']);
  });

  it('credits the writer and the translator from a Global Voices footer', () => {
    const footer = "<a href='#' class='user-link'>Jean Sovon</a> <a href='#' class='user-link'>Els Whittle</a>";
    const xml = rss(item({ extra: `<dc:creator>Els Whittle</dc:creator><description>Text</description><content:encoded><![CDATA[${footer}]]></content:encoded>` }));
    assert.equal(parseFeed(xml, feed({ creditAuthor: true }), { now: NOW })[0].summary, 'Jean Sovon, Els Whittle – Text');
  });

  it('skips items matching the feed’s exclude pattern anywhere in the item', () => {
    const xml = rss(
      item({ extra: '<content:encoded><![CDATA[<p>It is <a href="#">republished</a> by us.</p>]]></content:encoded>' }) +
        item({ title: 'Own story', link: 'https://example.com/b' }),
    );
    assert.deepEqual(parseFeed(xml, feed({ exclude: 'republished by' }), { now: NOW }).map((a) => a.title), ['Own story']);
  });

  it('uses the feed’s own maxAgeHours', () => {
    const xml = rss(item({ date: hoursAgo(72) }));
    assert.equal(parseFeed(xml, feed({ maxAgeHours: 96 }), { now: NOW }).length, 1);
  });

  it('drops old, future, untitled and linkless items, and an empty summary equal to the title', () => {
    const xml = rss(
      item({ title: 'Old', link: 'https://example.com/old', date: hoursAgo(72) }) +
        item({ title: 'Future', link: 'https://example.com/f', date: new Date(NOW.getTime() + 5 * 3_600_000).toUTCString() }) +
        item({ title: '', link: 'https://example.com/e' }) +
        item({ title: 'No link', link: 'not a url' }) +
        item({ title: 'Same', link: 'https://example.com/s', extra: '<description>Same</description>' }),
    );
    const articles = parseFeed(xml, feed(), { now: NOW });
    assert.deepEqual(articles.map((a) => a.title), ['Same']);
    assert.equal(articles[0].summary, null);
  });

  it('sorts newest first, caps the count and keeps undated items last', () => {
    const xml = rss(
      item({ title: 'Undated', link: 'https://example.com/u', date: '' }) +
        item({ title: 'Older', link: 'https://example.com/o', date: hoursAgo(5) }) +
        item({ title: 'Newer', link: 'https://example.com/n', date: hoursAgo(1) }),
    );
    assert.deepEqual(parseFeed(xml, feed(), { now: NOW }).map((a) => a.title), ['Newer', 'Older', 'Undated']);
    assert.equal(parseFeed(xml, feed(), { now: NOW, maxPerFeed: 1 }).length, 1);
  });
});

const response = (body, status = 200) => ({
  ok: status < 400,
  status,
  headers: new Headers({ 'content-type': 'application/rss+xml; charset=utf-8' }),
  arrayBuffer: async () => new TextEncoder().encode(body).buffer,
});

describe('buildNews', () => {
  it('merges feeds, removes duplicate stories and keeps a failed feed’s recent articles', async () => {
    const feeds = [feed({ id: 'a', url: 'https://a.example/rss' }), feed({ id: 'b', url: 'https://b.example/rss' }), feed({ id: 'c', name: 'C new name', url: 'https://c.example/rss' })];
    const bodies = {
      'https://a.example/rss': rss(item({ title: 'A1', link: 'https://example.com/shared', date: hoursAgo(2) })),
      'https://b.example/rss': rss(item({ title: 'B1', link: 'https://example.com/shared?utm_source=b', date: hoursAgo(2) }) + item({ title: 'B2', link: 'https://example.com/b2', date: hoursAgo(1) })),
    };
    const fetchImpl = async (url) => (bodies[url] ? response(bodies[url]) : response('', 503));
    const previous = [
      { id: 'old1', feedId: 'c', source: 'C', title: 'C kept', url: 'https://c.example/1', publishedAt: new Date(NOW - 3 * 3_600_000).toISOString() },
      { id: 'old2', feedId: 'c', source: 'C', title: 'C too old', url: 'https://c.example/2', publishedAt: new Date(NOW - 30 * 3_600_000).toISOString() },
    ];
    const logs = [];
    const { articles, report } = await buildNews({ feeds, previous, fetchImpl, now: NOW, log: (m) => logs.push(m) });

    assert.deepEqual(articles.map((a) => a.title), ['B2', 'A1', 'C kept']);
    assert.equal(articles.find((a) => a.title === 'C kept').source, 'C new name');
    assert.deepEqual(report.failed, ['c']);
    assert.match(logs[0], /c failed: HTTP 503/);
  });

  it('treats a feed with no usable items as failed', async () => {
    const { report } = await buildNews({ feeds: [feed()], fetchImpl: async () => response(rss('')), now: NOW });
    assert.deepEqual(report.failed, ['test']);
  });
});

describe('shouldWriteNews', () => {
  const articles = [{ id: '1' }];
  it('writes when the list changed or the file is old', () => {
    assert.equal(shouldWriteNews(null, articles, NOW, 6), true);
    assert.equal(shouldWriteNews({ generatedAt: NOW.toISOString(), articles: [{ id: '2' }] }, articles, NOW, 6), true);
    assert.equal(shouldWriteNews({ generatedAt: new Date(NOW - 7 * 3_600_000).toISOString(), articles }, articles, NOW, 6), true);
  });
  it('skips an identical, recent list', () => {
    assert.equal(shouldWriteNews({ generatedAt: new Date(NOW - 3_600_000).toISOString(), articles }, articles, NOW, 6), false);
  });
});
