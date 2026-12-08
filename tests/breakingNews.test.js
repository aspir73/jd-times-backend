import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pickBreaking, classify, detectBreaking, getBreaking, titleTokens, sameEvent } from '../src/breakingNews.js';

const NOW = Date.parse('2026-12-07T04:10:00Z');
const art = (id, title, source, minutesAgo = 30, category = 'IT기술') => ({
  articleId: id, title, link: `https://x/${id}`, source, category, firstSeenMs: NOW - minutesAgo * 60000,
});

test('classify: work-related breaking items only, no stock-price stories', () => {
  assert.ok(classify('[속보] 삼성전자, 美 냉각업체 인수'));
  assert.ok(classify('[긴급] LG CNS 클라우드PC 해킹 의심'));
  assert.equal(classify('[속보] 서울 지하철 2호선 운행 재개'), null); // 업무 무관
  assert.equal(classify('[속보] 삼성전자 주가 5% 급등'), null); // 주가 기사
  assert.equal(classify('삼성전자, 새 갤럭시 출시'), null); // 표시·사건 없음
});

test('same-event grouping ignores generic company/topic words', () => {
  assert.ok(sameEvent(titleTokens('NHN클라우드 광주 데이터센터 해킹'), titleTokens('NHN클라우드, 광주리전 해킹…GPU 취약점')));
  assert.equal(sameEvent(titleTokens('기업 내 섀도 AI 보안 비상'), titleTokens('KISA, 중소기업 AI 보안 지원 확대')), false);
});

test('pickBreaking: marker story or multi-outlet incident; one outlet without marker is not enough', () => {
  assert.equal(pickBreaking([art('a', 'LG CNS 클라우드PC 해킹 정황', '데일리시큐')], { now: NOW }), null);
  const b = pickBreaking(
    [
      art('a', 'NHN클라우드 광주 데이터센터 해킹', '뉴시스', 20),
      art('b', 'NHN클라우드 광주리전 해킹…GPU 취약점 악용', '디지털데일리', 40),
      art('c', 'NHN클라우드, 광주 데이터센터 해킹 당해', '경향신문', 50),
      art('d', '삼성전자 새 TV 공개', '전자신문', 10),
      art('e', 'NHN클라우드 해킹 커뮤니티 글', '클리앙', 10, 'IT 커뮤니티'),
      art('f', 'NHN클라우드 광주 해킹 소식', 'GeekNews', 10, 'IT / 커뮤니티'),
    ],
    { now: NOW }
  );
  assert.equal(b.outlets, 3);
  assert.ok(b.title.includes('NHN클라우드'));
  // [긴급] + 우리 회사 관련이면 1곳이어도 우선
  const c = pickBreaking(
    [art('a', 'NHN클라우드 광주 데이터센터 해킹', '뉴시스'), art('b', 'NHN클라우드 광주리전 해킹', '디지털데일리'), art('c', 'NHN클라우드 데이터센터 광주 해킹 당해', '경향신문'), art('l', '[긴급] LG CNS, 계열사 클라우드PC 해킹 의심…접속 중단', '데일리시큐', 5)],
    { now: NOW }
  );
  assert.ok(c.title.startsWith('[긴급] LG CNS'));
  // 3시간보다 오래된 기사는 후보가 아니다
  assert.equal(pickBreaking([art('a', '[속보] 삼성전자 냉각업체 인수', '연합', 200)], { now: NOW }), null);
});

function fakeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    });
    return make([]);
  };
  const m = new Map();
  return {
    sqlite,
    DB: { prepare },
    RSS_CACHE: { get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => void m.set(k, v) },
  };
}
const insert = (env, id, title, source, minutesAgo) =>
  env.sqlite
    .prepare(`INSERT INTO archived_articles (article_id, title, link, source, category, first_seen_at) VALUES (?, ?, ?, ?, 'IT기술', datetime('now', ?))`)
    .run(id, title, `https://x/${id}`, source, `-${minutesAgo} minutes`);

test('detectBreaking: notifies a new event once, then only updates the card', async () => {
  const env = fakeEnv();
  const pushes = [];
  const notify = async (p) => (pushes.push(p), { sent: 1 });
  insert(env, 'a', '[속보] NHN클라우드 광주 데이터센터 해킹', 'KBC', 30);

  let r = await detectBreaking(env, { notify });
  assert.equal(r.isNew, true);
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0].body.includes('NHN클라우드'));
  assert.equal((await getBreaking(env)).articleId, 'a');

  // 같은 사건 기사가 더 들어옴 → 카드만 갱신, 알림 없음
  insert(env, 'b', 'NHN클라우드 광주리전 해킹…GPU 취약점 악용', '디지털데일리', 10);
  insert(env, 'c', 'NHN클라우드, 광주 데이터센터 해킹 당해', '경향신문', 5);
  r = await detectBreaking(env, { notify });
  assert.equal(r.updated, true);
  assert.equal(pushes.length, 1);
  assert.equal((await getBreaking(env)).outlets, 3);

  // 다른 사건 → 새 알림
  insert(env, 'l', '[긴급] LG CNS, 계열사 클라우드PC 해킹 의심…접속 중단', '데일리시큐', 1);
  r = await detectBreaking(env, { notify });
  assert.equal(r.isNew, true);
  assert.equal(pushes.length, 2);
  assert.equal((await getBreaking(env)).articleId, 'l');

  // 7시간 뒤엔 카드가 내려간다
  assert.equal(await getBreaking(env, { now: Date.now() + 7 * 3600 * 1000 }), null);
});

test('breaking: legal follow-up stories are not breaking unless marked [속보]', async () => {
  const { classify } = await import('../src/breakingNews.js');
  assert.equal(classify("대륙아주, '삼성 자회사 기술유출 가담' 혐의 대표변호사 사임서 수리"), null);
  assert.equal(classify('반도체 기술유출 가담 혐의…대형 로펌 대표변호사 구속'), null);
  assert.ok(classify('[속보] 삼성전자 기술유출 일당 구속 기소'));
  assert.ok(classify('LG CNS 해킹 정황…클라우드PC 접속 중단'));
  assert.ok(classify('오픈AI CEO 전격 사임'));
});
