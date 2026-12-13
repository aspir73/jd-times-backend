import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchGoogleFeeds, getFetchCount, parseRssItems } from '../src/rss.js';
import { slimGoogleNewsXml } from '../nas-decode-server/server.js';

const xmlFor = (n) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
<item><title>기사 ${n} - 언론사</title><link>https://news.google.com/rss/articles/${n}</link><guid isPermaLink="false">${n}</guid><pubDate>Wed, 02 Dec 2026 23:00:00 GMT</pubDate><description>&lt;a href="x"&gt;기사 ${n}&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font&gt;언론사&lt;/font&gt;</description><source url="https://x.com">언론사</source></item>
</channel></rss>`;

function fakeKv(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v) };
}

const feeds = (count) =>
  Array.from({ length: count }, (_, i) => ({ id: i + 1, title: `f${i + 1}`, category: 'c', rss_url: `https://news.google.com/rss/search?q=${i + 1}` }));

const relayEnv = () => ({ RSS_CACHE: fakeKv({ 'system:decode_proxy_url': 'https://relay.example/decode' }), DECODE_PROXY_TOKEN: 'tok' });

async function withFetch(impl, run) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: new URL(String(url)), opts });
    return impl(new URL(String(url)), opts);
  };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

const batchOk = (url, opts) =>
  Response.json({ results: JSON.parse(opts.body).urls.map((u) => ({ ok: true, xml: xmlFor(new URL(u).searchParams.get('q')) })) });

test('29 feeds use 2 batch requests and keep feed order', async () => {
  await withFetch(batchOk, async (calls) => {
    const env = relayEnv();
    const before = getFetchCount();
    const results = await fetchGoogleFeeds(feeds(29), env);
    assert.equal(getFetchCount() - before, 2);
    assert.equal(calls[0].url.pathname, '/rss-google-batch');
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer tok');
    assert.equal(results.length, 29);
    results.forEach((r, i) => assert.equal(r.value[0].title, `기사 ${i + 1}`));
    assert.equal([...env.RSS_CACHE.m.keys()].filter((k) => k.startsWith('rss:')).length, 0);
  });
});

test('writeCache stores each feed; force=false then skips the relay', async () => {
  await withFetch(batchOk, async (calls) => {
    const env = relayEnv();
    await fetchGoogleFeeds(feeds(3), env, { writeCache: true });
    const results = await fetchGoogleFeeds(feeds(3), env, { force: false });
    assert.equal(calls.length, 1);
    assert.ok(results.every((r) => r.value.length === 1));
  });
});

test('NAS outage stays well under the 50 request limit', async () => {
  await withFetch(() => new Response('down', { status: 502 }), async () => {
    const before = getFetchCount();
    const results = await fetchGoogleFeeds(feeds(60), { ...relayEnv(), RSS2JSON_API_KEY: 'k' });
    assert.ok(getFetchCount() - before <= 3 + 8 * 4, String(getFetchCount() - before));
    assert.ok(results.every((r) => r.status === 'rejected'));
  });
});

test('one failed feed in a batch is retried without the relay', async () => {
  const impl = (url, opts) => {
    if (url.hostname !== 'relay.example') return new Response(xmlFor('직접'), { status: 200 });
    return Response.json({ results: [{ ok: true, xml: xmlFor(1) }, { ok: false, error: 'HTTP_503' }] });
  };
  await withFetch(impl, async (calls) => {
    const results = await fetchGoogleFeeds(feeds(2), relayEnv());
    assert.equal(results[1].value[0].title, '기사 직접');
    assert.deepEqual(calls.map((c) => c.url.hostname), ['relay.example', 'news.google.com']);
  });
});

test('old relay (404) falls back to per-feed /rss', async () => {
  const impl = (url) => (url.pathname === '/rss' ? new Response(xmlFor(1), { status: 200 }) : new Response('no', { status: 404 }));
  await withFetch(impl, async (calls) => {
    const results = await fetchGoogleFeeds(feeds(12), relayEnv());
    assert.ok(results.every((r) => r.status === 'fulfilled'));
    assert.equal(calls.length, 13);
  });
});

test('slimming search feeds does not change parsed articles', () => {
  const full = xmlFor(1);
  const slim = slimGoogleNewsXml('https://news.google.com/rss/search?q=1', full);
  assert.ok(!slim.includes('<description>') && !slim.includes('<guid'));
  assert.deepEqual(parseRssItems(slim), parseRssItems(full));
  assert.equal(slimGoogleNewsXml('https://news.google.com/rss/topics/x', full), full);
});
