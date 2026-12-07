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
    assert.ok(![...env.RSS_CACHE.m.keys()].some((k) => k.startsWith('rss:')), 'no KV write by default (KV write quota)');
    await fetchArticlesForFeed({ id: 1, title: 'f', rss_url: GN }, env, true, { writeCache: true });
    calls.splice(1);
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

test('relay outlet feeds: RSS and Atom parsing, 48h window, newest first, domain allowlist', async () => {
  const { parseOutletFeed, isAllowedOutletUrl, parseOutletBatchBody } = await import('../nas-decode-server/server.js');
  const now = Date.parse('2026-12-05T00:00:00Z');
  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title><![CDATA[Older &amp; kept]]></title><link>https://www.macrumors.com/a</link><pubDate>Thu, 04 Dec 2026 01:00:00 GMT</pubDate>
      <description><![CDATA[<p>Apple this week <b>adjusted</b> prices.</p>]]></description></item>
    <item><title>Newest - with dash</title><link>https://www.macrumors.com/b</link><pubDate>Thu, 04 Dec 2026 21:00:00 GMT</pubDate>
      <description>&lt;p&gt;Escaped &amp;amp; html&lt;/p&gt;</description></item>
    <item><title>Too old</title><link>https://www.macrumors.com/c</link><pubDate>Mon, 01 Dec 2026 01:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const items = parseOutletFeed(rss, { now });
  assert.deepEqual(items.map((i) => i.title), ['Newest - with dash', 'Older & kept']); // 제목의 ' - '를 자르지 않는다
  assert.equal(items[0].summary, 'Escaped & html');
  assert.equal(items[1].summary, 'Apple this week adjusted prices.');
  assert.equal(items[0].pubDate, '2026-12-04T21:00:00.000Z');

  const atom = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry><title type="html">Verge story</title><link rel="alternate" type="text/html" href="https://www.theverge.com/x/1"/>
      <published>2026-12-04T20:00:00Z</published><summary type="html">&lt;p&gt;Short summary&lt;/p&gt;</summary></entry>
  </feed>`;
  assert.deepEqual(parseOutletFeed(atom, { now }), [
    { title: 'Verge story', link: 'https://www.theverge.com/x/1', pubDate: '2026-12-04T20:00:00.000Z', summary: 'Short summary' },
  ]);

  assert.equal(isAllowedOutletUrl('https://feeds.feedburner.com/TheHackersNews'), true);
  assert.equal(isAllowedOutletUrl('https://www.theverge.com/rss/index.xml'), true);
  assert.equal(isAllowedOutletUrl('https://theverge.com.evil.example/'), false);
  assert.equal(isAllowedOutletUrl('http://192.168.0.1/feed'), false);
  assert.equal(isAllowedOutletUrl('file:///etc/passwd'), false);
  assert.equal(parseOutletBatchBody(JSON.stringify({ urls: Array(21).fill('https://www.wired.com/feed/rss') })), null);
});

test('relay clien board: list HTML → items, skips notices/rumors/old posts, only the news board URL', async () => {
  const { parseClienBoard, isClienBoardUrl } = await import('../nas-decode-server/server.js');
  const now = Date.parse('2026-12-05T12:00:00+09:00');
  const row = (cls, sn, title, ts) => `<div class="list_item ${cls}" data-role="list-row">
    <a class="list_subject" href="/service/board/news/${sn}?od=T31&amp;po=0&amp;category=0&amp;groupCd=" data-role="cut-string">
      <span class="subject_fixed" data-role="list-title-text" title="${title}">${title}</span></a>
    <div class="list_time"><span class="time popover">12-04<span class="timestamp">${ts}</span></span></div></div>`;
  const html = [
    row('notice', 1, '공지사항', '2026-12-05 09:00:00'),
    row('symph_row  ', 19302581, '메타, AI 기기 &#039;뮤즈 참&#039; 판매 기대 이상', '2026-12-04 19:48:51'),
    row('symph_row  ', 19302545, '[루머] 애플 20주년 아이폰', '2026-12-04 17:47:00'),
    row('symph_row  ', 19300000, '오래된 글', '2026-12-02 10:00:00'),
  ].join('\n');
  assert.deepEqual(parseClienBoard(html, { now }), [
    {
      title: "메타, AI 기기 '뮤즈 참' 판매 기대 이상",
      link: 'https://www.clien.net/service/board/news/19302581',
      pubDate: '2026-12-04T10:48:51.000Z',
      summary: '',
    },
  ]);
  assert.equal(isClienBoardUrl('https://www.clien.net/service/board/news'), true);
  assert.equal(isClienBoardUrl('https://www.clien.net/service/board/park'), false);
  assert.equal(isClienBoardUrl('https://www.clien.net/service/board/news?po=1'), false);
});

test('worker outlet batch: one relay request for many outlet feeds, per-feed results, relay down → all failed', async () => {
  const { fetchOutletFeedsViaNas, isGoogleNewsFeed } = await import('../src/rss.js');
  assert.equal(isGoogleNewsFeed({ rss_url: 'https://news.google.com/rss/search?q=a' }), true);
  assert.equal(isGoogleNewsFeed({ rss_url: 'https://www.theverge.com/rss/index.xml' }), false);

  const feeds = [
    { id: 70, title: 'The Verge', category: '외신 IT', rss_url: 'https://www.theverge.com/rss/index.xml' },
    { id: 71, title: 'Dark Reading', category: '외신 보안', rss_url: 'https://www.darkreading.com/rss.xml' },
  ];
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push([new URL(url).pathname, init.method, JSON.parse(init.body).urls.length]);
    return Response.json({
      results: [
        { url: feeds[0].rss_url, ok: true, items: [{ title: 'Story', link: 'https://www.theverge.com/x/1', pubDate: '2026-12-04T20:00:00.000Z', summary: 'A real summary of the story here.' }] },
        { url: feeds[1].rss_url, ok: false, error: 'HTTP_403' },
      ],
    });
  };
  const env = { RSS_CACHE: { get: async () => 'https://relay.example/decode' }, DECODE_PROXY_TOKEN: 't' };
  try {
    const out = await fetchOutletFeedsViaNas(feeds, env);
    assert.deepEqual(calls, [['/rss-batch', 'POST', 2]]);
    assert.equal(out.get(70).ok, true);
    assert.deepEqual(out.get(70).items[0], {
      title: 'Story', link: 'https://www.theverge.com/x/1', pubDate: '2026-12-04T20:00:00.000Z',
      source: 'The Verge', category: '외신 IT', feedId: 70, feedTitle: 'The Verge', summary: 'A real summary of the story here.',
    });
    assert.deepEqual(out.get(71), { ok: false, error: 'HTTP_403' });

    globalThis.fetch = async () => new Response('down', { status: 530 });
    const down = await fetchOutletFeedsViaNas(feeds, env);
    assert.deepEqual([...down.values()].map((r) => r.ok), [false, false]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
