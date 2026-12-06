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

const item = (id, order) => ({ articleId: id, order, title: `T${id}`, link: `https://x/${id}`, source: 'S', category: '삼성전자' });
const pickedIds = (db) =>
  db.sqlite.prepare('SELECT article_id FROM picked_articles WHERE user_id = 1 ORDER BY sort_order').all().map((r) => r.article_id);

test('Top 10 replaces the previous run’s auto scraps, keeps manual and bookmarked ones', async () => {
  const db = fakeD1();
  const env = { DB: db, RSS_CACHE: fakeKv() };
  // 사용자가 직접 스크랩해 둔 기사 m1 (Top 10에도 뽑힘)
  db.sqlite.exec(`INSERT INTO picked_articles (user_id, article_id, title, link, sort_order) VALUES (1, 'm1', 'M', 'https://x/m1', 0)`);

  let r = await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-07 07:31', top: [item('a', 1), item('b', 2), item('m1', 3)] });
  assert.deepEqual(r, { generatedAt: '2026-12-07 07:31', added: 2, removed: 0 });
  assert.deepEqual(pickedIds(db), ['m1', 'a', 'b']);

  // 같은 회차 다시 조회 → 아무것도 안 함
  r = await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-07 07:31', top: [item('a', 1)] });
  assert.equal(r.skipped, 'UP_TO_DATE');

  // b는 사용자가 북마크 → 리셋에서 지키기
  db.sqlite.exec(`INSERT INTO user_article_status (user_id, article_id, is_bookmarked, is_picked) VALUES (1, 'b', 1, 1)
                  ON CONFLICT(user_id, article_id) DO UPDATE SET is_bookmarked = 1`);

  // 12:00 회차: c, d — a는 리셋, b는 북마크라 남음, m1은 직접 스크랩이라 남음
  r = await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-07 12:02', top: [item('c', 1), item('d', 2)] });
  assert.deepEqual(r, { generatedAt: '2026-12-07 12:02', added: 2, removed: 1 });
  assert.deepEqual(pickedIds(db).sort(), ['b', 'c', 'd', 'm1']);
  const a = db.sqlite.prepare(`SELECT is_picked FROM user_article_status WHERE user_id = 1 AND article_id = 'a'`).get();
  assert.equal(a.is_picked, 0);

  // 16:30 회차: d가 다시 뽑히고 e 추가 → c만 리셋, d는 유지
  r = await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-07 16:33', top: [item('d', 1), item('e', 2)] });
  assert.deepEqual(r, { generatedAt: '2026-12-07 16:33', added: 1, removed: 1 });
  assert.deepEqual(pickedIds(db).sort(), ['b', 'd', 'e', 'm1']);

  // 다음 날 07:30: d, e 모두 리셋
  r = await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-08 07:30', top: [item('f', 1)] });
  assert.deepEqual(r, { generatedAt: '2026-12-08 07:30', added: 1, removed: 2 });
  assert.deepEqual(pickedIds(db).sort(), ['b', 'f', 'm1']);
});

test('no run or empty Top 10 → nothing changes', async () => {
  const env = { DB: fakeD1(), RSS_CACHE: fakeKv() };
  assert.equal((await syncTodayTopPicks(env, 1, null)).skipped, 'NO_RUN');
  assert.equal((await syncTodayTopPicks(env, 1, { generatedAt: '2026-12-07 07:30', top: [] })).skipped, 'NO_RUN');
});
