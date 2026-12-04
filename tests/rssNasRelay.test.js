import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchArticlesForFeed, fetchRssViaNasRelay } from '../src/rss.js';
import { parseGoogleNewsRssUrl } from '../nas-decode-server/server.js';

const XML = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item><title>기사 A - 언론사</title><link>https://news.google.com/rss/articles/abc</link><pubDate>Wed, 02 Dec 2026 23:00:00 GMT</pubDate><source url="https://x.com">언론사</source></item>
</channel></rss>`;

function fakeKv(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) };
}

const GN = 'https://news.google.com/rss/search?q=when%3A7d%20a&hl=ko&gl=KR&ceid=KR:ko';

test('feeds are fetched through the NAS relay /rss first', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), auth: opts?.headers?.Authorization });
    return new Response(XML, { status: 200 });
  };
  try {
    const env = { RSS_CACHE: fakeKv({ 'system:decode_proxy_url': 'https://relay.example/decode' }), DECODE_PROXY_TOKEN: 'tok' };
    const items = await fetchArticlesForFeed({ id: 1, title: 'f', rss_url: GN }, env, true);
    assert.equal(items.length, 1);
    assert.equal(calls.length, 1);
    const u = new URL(calls[0].url);
    assert.equal(u.origin + u.pathname, 'https://relay.example/rss');
    assert.equal(u.searchParams.get('url'), GN);
    assert.equal(calls[0].auth, 'Bearer tok');
    assert.ok([...env.RSS_CACHE.m.keys()].some((k) => k.startsWith('rss:')), 'cached for stale fallback');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('relay failure or non-RSS body falls through (null)', async () => {
  const realFetch = globalThis.fetch;
  const env = { RSS_CACHE: fakeKv({ 'system:decode_proxy_url': 'https://relay.example/decode' }) };
  try {
    globalThis.fetch = async () => new Response('busy', { status: 503 });
    assert.equal(await fetchRssViaNasRelay(GN, env), null);
    globalThis.fetch = async () => new Response('<html>captcha</html>', { status: 200 });
    assert.equal(await fetchRssViaNasRelay(GN, env), null);
    // 구글 뉴스가 아닌 주소는 릴레이를 쓰지 않는다
    assert.equal(await fetchRssViaNasRelay('https://www.boannews.com/rss', env), null);
    // 릴레이 주소가 없으면 null
    assert.equal(await fetchRssViaNasRelay(GN, { RSS_CACHE: fakeKv() }), null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('NAS /rss only accepts https://news.google.com/rss URLs', () => {
  assert.equal(parseGoogleNewsRssUrl(GN), GN);
  assert.equal(parseGoogleNewsRssUrl('https://news.google.com/rss/search?q=a&hl=en-US&gl=US&ceid=US%3Aen') !== null, true);
  assert.equal(parseGoogleNewsRssUrl('http://news.google.com/rss/search?q=a'), null);
  assert.equal(parseGoogleNewsRssUrl('https://evil.com/rss'), null);
  assert.equal(parseGoogleNewsRssUrl('https://news.google.com.evil.com/rss'), null);
  assert.equal(parseGoogleNewsRssUrl('https://news.google.com/articles/x'), null);
  assert.equal(parseGoogleNewsRssUrl(null), null);
});

test('relay batch: body validation (1~20 string urls) and ordered concurrency-limited mapping', async () => {
  const { parseBatchBody, mapWithConcurrency } = await import('../nas-decode-server/server.js');
  assert.deepEqual(parseBatchBody('{"urls":["a","b"],"summary":true}'), { urls: ['a', 'b'], summary: true });
  assert.equal(parseBatchBody('{"urls":[]}'), null);
  assert.equal(parseBatchBody(JSON.stringify({ urls: Array(21).fill('x') })), null);
  assert.equal(parseBatchBody('{"urls":[1]}'), null);
  assert.equal(parseBatchBody('not json'), null);

  let running = 0;
  let peak = 0;
  const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 2, async (ms, i) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, ms));
    running--;
    return i * 10;
  });
  assert.deepEqual(out, [0, 10, 20, 30, 40, 50]);
  assert.equal(peak, 2);
});
