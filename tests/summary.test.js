import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { extractSummary } from '../src/rss.js';
import { cleanArticleSummary } from '../src/utils/googleNewsDecoder.js';
import { backfillOriginalLinks, summaryUnlessTitle } from '../src/dailyExport.js';
import { upsertArchivedArticles } from '../src/db.js';
import { extractDescription, isPrivateIp } from '../nas-decode-server/server.js';

function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => sqlite.prepare(sql).run(...params),
      _exec: () => sqlite.prepare(sql).run(...params),
    });
    return make([]);
  };
  return { sqlite, prepare, batch: async (stmts) => stmts.map((s) => s._exec()) };
}

/** backfill 결과에서 처리 건수만 */
const pickCounts = (r) => ({ tried: r.tried, decoded: r.decoded });

test('google news "제목&nbsp;&nbsp;언론사" description is not stored as a summary', () => {
  const title = '미 공군 클라우드 시스템 해킹당했다…군사 기밀 유출됐나?';
  assert.equal(extractSummary(`${title}&nbsp;&nbsp;라디오코리아`, title, '라디오코리아'), '');
  assert.equal(extractSummary(`${title}  라디오코리아`, title, '라디오코리아'), '');
  const real = '[AI로 AI와 싸운다] AI 보안 도구는 이 개념을 디지털 활동에 적용한다.&nbsp;&nbsp;AI넷';
  assert.equal(extractSummary(real, 'AI로 AI와 싸운다', 'AI넷'), '[AI로 AI와 싸운다] AI 보안 도구는 이 개념을 디지털 활동에 적용한다. AI넷');
});

test('cleanArticleSummary drops short/non-string values and caps length', () => {
  assert.equal(cleanArticleSummary(undefined), '');
  assert.equal(cleanArticleSummary('짧음'), '');
  assert.equal(cleanArticleSummary('  금융위원회가  AI 에이전트 결제 실증을 내년 1월부터 시작한다고 밝혔다. '), '금융위원회가 AI 에이전트 결제 실증을 내년 1월부터 시작한다고 밝혔다.');
  assert.equal(cleanArticleSummary('가'.repeat(400)).length, 301);
});

test('backfill stores the relay summary; re-collection with an empty RSS summary keeps it', async () => {
  const db = fakeD1();
  db.sqlite.exec(`INSERT INTO feeds (id, title, type, rss_url, category) VALUES (1, '보안', 'GOOGLE_KEYWORD', 'https://news.google.com/rss/search?q=a', '보안')`);
  db.sqlite.exec(`INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES (1, 1, '보안', '보안')`);
  const link = 'https://news.google.com/rss/articles/CBMi1?oc=5';
  await upsertArchivedArticles(db, [{ articleId: 'a1', feedId: 1, title: '기사', link, summary: '' }]);

  const realFetch = globalThis.fetch;
  let askedSummary;
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname === '/decode-batch') return new Response('not found', { status: 404 }); // 예전 릴레이: 1건씩
    askedSummary = new URL(url).searchParams.get('summary');
    return Response.json({ url: 'https://news.example.com/1', summary: '금융위원회가 AI 에이전트 결제 실증을 내년부터 시작한다.' });
  };
  try {
    const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' } };
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 10)), { tried: 1, decoded: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(askedSummary, '1');
  const get = () => db.sqlite.prepare(`SELECT original_link, summary FROM archived_articles WHERE article_id='a1'`).get();
  assert.deepEqual({ ...get() }, { original_link: 'https://news.example.com/1', summary: '금융위원회가 AI 에이전트 결제 실증을 내년부터 시작한다.' });

  // 다음 수집 때 RSS가 빈 요약을 줘도 지워지지 않는다
  await upsertArchivedArticles(db, [{ articleId: 'a1', feedId: 1, title: '기사', link, summary: '' }]);
  assert.equal(get().summary, '금융위원회가 AI 에이전트 결제 실증을 내년부터 시작한다.');
  // RSS가 진짜 요약을 주면 그것으로 갱신
  await upsertArchivedArticles(db, [{ articleId: 'a1', feedId: 1, title: '기사', link, summary: 'RSS 요약입니다' }]);
  assert.equal(get().summary, 'RSS 요약입니다');
});

test('archive: unchanged articles are not rewritten (D1 daily write quota)', async () => {
  const db = fakeD1();
  const link = 'https://news.google.com/rss/articles/CBMi2?oc=5';
  const a = { articleId: 'b1', feedId: 1, title: '기사', link, summary: '' };
  assert.deepEqual(await upsertArchivedArticles(db, [a]), { written: 1, skipped: 0 });
  assert.deepEqual(await upsertArchivedArticles(db, [a]), { written: 0, skipped: 1 });
  assert.deepEqual(await upsertArchivedArticles(db, [{ ...a, title: '[중국] 번역 제목' }]), { written: 1, skipped: 0 });
  assert.deepEqual(await upsertArchivedArticles(db, [{ ...a, title: '[중국] 번역 제목', embedding: [0.1, 0.2] }]), { written: 1, skipped: 0 });
  // 임베딩이 이미 있으면 같은 기사가 임베딩 없이 다시 들어와도 안 쓴다
  assert.deepEqual(await upsertArchivedArticles(db, [{ ...a, title: '[중국] 번역 제목' }]), { written: 0, skipped: 1 });
  const row = db.sqlite.prepare(`SELECT title, embedding FROM archived_articles WHERE article_id='b1'`).get();
  assert.equal(row.title, '[중국] 번역 제목');
  assert.equal(row.embedding, '[0.1,0.2]');
});

test('a description that only repeats the headline is not used as a summary', () => {
  const title = '[단독] LG전자, HVAC 신기술 R&D조직 신설…AIDC 냉각 시장 선점한다';
  assert.equal(summaryUnlessTitle(title, title), '');
  assert.equal(summaryUnlessTitle('LG전자, HVAC 신기술 R&D조직 신설 AIDC 냉각 시장 선점한다 - 서울경제', title), '');
  const real = 'LG전자가 CTO 산하 HS선행연구소를 HS·ES 선행연구소로 확대 개편해 액침냉각 기술을 개발한다.';
  assert.equal(summaryUnlessTitle(real, title), real);
  assert.equal(summaryUnlessTitle('', title), '');
});

test('relay: description meta extraction (og first, entity decoding, either attribute order)', () => {
  const html = `<html><head><meta name="description" content="사이트 기본 설명입니다 아주 길게 씁니다 정말로">
    <meta content="금융위원회가 &quot;AI 에이전트&quot; 결제를 내년 1월부터 실증한다 &amp; 망분리 완화" property="og:description"></head><body></body></html>`;
  assert.equal(extractDescription(html), '금융위원회가 "AI 에이전트" 결제를 내년 1월부터 실증한다 & 망분리 완화');
  assert.equal(extractDescription('<head><meta name="description" content="짧음"></head>'), '');
  assert.equal(extractDescription('<head><title>x</title></head>'), '');
});

test('relay: private/internal addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.28', '172.20.0.1', '169.254.1.1', '::1', '::ffff:192.168.0.1', 'fd00::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '211.115.106.10', '2606:4700::1111']) assert.equal(isPrivateIp(ip), false, ip);
});
