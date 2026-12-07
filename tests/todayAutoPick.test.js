import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { syncTodayTopPicks } from '../src/todayAutoPick.js';

function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => sqlite.prepare(sql).run(...params),
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
      _exec: () => sqlite.prepare(sql).run(...params),
    });
    return make([]);
  };
  return { sqlite, prepare, batch: async (stmts) => stmts.map((s) => s._exec()) };
}

function fakeKv() {
  const m = new Map();
  return {
    get: async (k, type) => (m.has(k) ? (type === 'json' ? JSON.parse(m.get(k)) : m.get(k)) : null),
    put: async (k, v) => void m.set(k, v),
  };
}

const item = (id, order, title = `T${id}`) => ({ articleId: id, order, title, link: `https://x/${id}`, source: 'S', category: '삼성전자' });
const rows = (db) =>
  db.sqlite
    .prepare('SELECT article_id, title, digest_date FROM picked_articles WHERE user_id = 1 ORDER BY sort_order, article_id')
    .all()
    .map((r) => ({ ...r }));
const order = (db, day) => rows(db).filter((r) => r.digest_date === day).map((r) => r.article_id);
// KST 시각 → ms
const at = (kst) => Date.parse(kst.replace(' ', 'T') + ':00+09:00');
const run = (generatedAt, ...top) => ({ generatedAt, top });

test('daily flow: first run starts the day, later runs stack on top, manual scraps stay separate', async () => {
  const db = fakeD1();
  const env = { DB: db, RSS_CACHE: fakeKv() };
  const D = '2026-12-07';
  // 직접 스크랩 m1(오늘), m2(오늘, 나중에 Top으로 뽑힘), y1(어제 자동 스크랩된 기사)
  db.sqlite.exec(`INSERT INTO picked_articles (user_id, article_id, title, link, digest_date, sort_order) VALUES
    (1, 'm1', 'M1', 'https://x/m1', '${D}', 0), (1, 'm2', 'Original title', 'https://x/m2', '${D}', 1)`);

  const r07 = run(`${D} 07:23`, item('a', 1, '1. [외신] 애플 발표'), item('b', 2));
  let r = await syncTodayTopPicks(env, 1, [r07], { now: at(`${D} 07:30`) });
  assert.equal(r.added, 2);
  assert.deepEqual(r.autoIds.sort(), ['a', 'b']);
  assert.equal(rows(db).find((x) => x.article_id === 'a').title, '[외신] 애플 발표'); // 순위 번호 뗌, 외신 표시 유지
  assert.deepEqual(order(db, D).slice(0, 2), ['a', 'b']);

  // 같은 회차 다시 조회 → 아무것도 안 함
  r = await syncTodayTopPicks(env, 1, [r07], { now: at(`${D} 08:00`) });
  assert.equal(r.skipped, 'UP_TO_DATE');

  // 사용자가 b를 지움 → 12:00에 다시 뽑혀도 넣지 않음. m2(직접 스크랩)가 뽑히면 자동 스크랩으로 옮기고 시트 제목으로
  db.sqlite.exec(`DELETE FROM picked_articles WHERE article_id = 'b'`);
  // 13시에 처음 열었고 12:00·16:30 회차가 둘 다 있다고 치면 시간순으로 모두 넣는다
  const r12 = run(`${D} 12:04`, item('c', 1), item('b', 2), item('m2', 3, '[외신] 번역 제목'));
  const r16 = run(`${D} 16:35`, item('d', 1), item('a', 2));
  r = await syncTodayTopPicks(env, 1, [r16, r12, r07], { now: at(`${D} 17:00`) });
  assert.equal(r.added, 3); // c, m2, d (b는 지운 기사, a는 이미 있음)
  assert.deepEqual(r.autoIds.sort(), ['a', 'c', 'd', 'm2']);
  // 16:30 묶음(d) → 12:00 묶음(c, m2) → 07:00 묶음(a) → 직접 스크랩(m1)
  assert.deepEqual(order(db, D), ['d', 'c', 'm2', 'a', 'm1']);
  assert.equal(rows(db).find((x) => x.article_id === 'm2').title, '[외신] 번역 제목');
  const bm = db.sqlite.prepare(`SELECT COUNT(*) AS n FROM user_article_status WHERE is_bookmarked = 1`).get();
  assert.equal(bm.n, 0); // 북마크는 켜지 않음

  // 다음 날(토요일) 첫 회차: 전날 칸은 그대로, 오늘 칸은 새로 시작. 어제 기사 a가 또 뽑히면 오늘 칸으로 옮긴다
  const E = '2026-12-08';
  r = await syncTodayTopPicks(env, 1, [run(`${E} 07:20`, item('e', 1), item('a', 2)), r16], { now: at(`${E} 07:30`) });
  assert.equal(r.added, 2);
  assert.deepEqual(order(db, E), ['e', 'a']);
  assert.deepEqual(order(db, D), ['d', 'c', 'm2', 'm1']);
  assert.deepEqual(r.autoIds.sort(), ['a', 'c', 'd', 'e', 'm2']); // 지난 날짜 자동분도 아이콘 표시용으로 유지
});

test('no runs for today → nothing changes', async () => {
  const env = { DB: fakeD1(), RSS_CACHE: fakeKv() };
  const now = at('2026-12-07 08:00');
  assert.equal((await syncTodayTopPicks(env, 1, null, { now })).skipped, 'UP_TO_DATE');
  assert.equal((await syncTodayTopPicks(env, 1, [run('2026-12-06 16:30', item('a', 1))], { now })).skipped, 'UP_TO_DATE');
  assert.equal((await syncTodayTopPicks(env, 1, [run('2026-12-07 07:30')], { now })).skipped, 'UP_TO_DATE');
});

test('v1 state of today is carried over', async () => {
  const db = fakeD1();
  const env = { DB: db, RSS_CACHE: fakeKv() };
  db.sqlite.exec(`INSERT INTO picked_articles (user_id, article_id, title, link, digest_date, sort_order) VALUES (1, 'a', 'A', 'https://x/a', '2026-12-07', 1)`);
  await env.RSS_CACHE.put('today_autopick:v1:1', JSON.stringify({ generatedAt: '2026-12-07 07:23', ids: ['a'] }));
  const r = await syncTodayTopPicks(env, 1, [run('2026-12-07 12:02', item('c', 1), item('a', 2))], { now: at('2026-12-07 12:30') });
  assert.equal(r.added, 1);
  assert.deepEqual(order(env.DB, '2026-12-07'), ['c', 'a']);
});
