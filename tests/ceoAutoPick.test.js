import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { importCeoPicks, isCeoAutoPickRun } from '../src/ceoAutoPick.js';
import { removePick } from '../src/db.js';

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

test('auto-pick runs only on morning collection runs from 07:30 KST', () => {
  const at = (iso, cron) => isCeoAutoPickRun({ cron, scheduledTime: Date.parse(iso) });
  assert.equal(at('2026-12-02T22:00:00Z', '*/30 21-23 * * *'), false); // 07:00 — 보고 작성 중
  assert.equal(at('2026-12-02T21:30:00Z', '*/30 21-23 * * *'), false);
  assert.equal(at('2026-12-02T22:30:00Z', '*/30 21-23 * * *'), true);
  assert.equal(at('2026-12-02T23:30:00Z', '*/30 21-23 * * *'), true);
  assert.equal(at('2026-12-03T00:30:00Z', '30 0 * * *'), true);
  assert.equal(at('2026-12-03T03:00:00Z', '0 * * * *'), false);
});

test('CEO report picks become Today News scraps + bookmarks, once', async () => {
  const db = fakeD1();
  db.sqlite.exec(`INSERT INTO feeds (id, title, type, rss_url, category) VALUES (1, '보안', 'GOOGLE_KEYWORD', 'https://news.google.com/rss/search?q=a', '보안')`);
  db.sqlite.exec(`INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES (1, 1, '내 보안', 'IT기술')`);
  db.sqlite.exec(`INSERT INTO archived_articles (article_id, feed_id, feed_title, title, link, pub_date) VALUES ('a1', 1, '보안', 'A', 'https://news.google.com/a1', 'Wed, 02 Dec 2026 01:00:00 GMT')`);
  // 사용자가 어제 직접 스크랩해 둔 기사 — 스크랩 기록은 그대로, 북마크만 켜져야 함
  db.sqlite.exec(`INSERT INTO picked_articles (user_id, article_id, title, link, digest_date, sort_order) VALUES (1, 'a2', 'B', 'https://x/b', '2026-12-02', 5)`);

  const report = {
    ok: true,
    reports: [
      {
        date: '2026-12-03',
        items: [
          { rank: 1, category: 'AI·보안', title: 'A', source: '보안뉴스', link: 'https://www.boannews.com/1', articleId: 'a1' },
          { rank: 2, category: 'AI·보안', title: 'B', source: '전자신문', link: 'https://x/b', articleId: 'a2' },
        ],
      },
    ],
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json(report);
  const env = { DB: db, RSS_CACHE: fakeKv(), EXPORT_WEBHOOK_URL: 'https://script/exec', EXPORT_WEBHOOK_TOKEN: 't' };
  const now = Date.parse('2026-12-02T22:30:00Z'); // 12/3(목) 07:30 KST
  try {
    assert.deepEqual(await importCeoPicks(env, { now }), { date: '2026-12-03', added: 1, bookmarkedOnly: 1 });

    const p1 = db.sqlite.prepare(`SELECT * FROM picked_articles WHERE article_id='a1'`).get();
    assert.equal(p1.digest_date, '2026-12-03');
    assert.equal(p1.feed_title, '내 보안');
    assert.equal(p1.link, 'https://www.boannews.com/1');
    assert.equal(p1.sort_order, 1);
    const p2 = db.sqlite.prepare(`SELECT digest_date, sort_order FROM picked_articles WHERE article_id='a2'`).get();
    assert.deepEqual({ ...p2 }, { digest_date: '2026-12-02', sort_order: 5 });
    const st = db.sqlite.prepare(`SELECT article_id, is_bookmarked, is_picked FROM user_article_status ORDER BY article_id`).all();
    assert.deepEqual(st.map((r) => ({ ...r })), [
      { article_id: 'a1', is_bookmarked: 1, is_picked: 1 },
      { article_id: 'a2', is_bookmarked: 1, is_picked: 1 },
    ]);

    // 사용자가 스크랩을 지우면 다음 실행에서 다시 넣지 않는다
    await removePick(db, 1, 'a1');
    assert.deepEqual(await importCeoPicks(env, { now: now + 1800000 }), { date: '2026-12-03', added: 0, bookmarkedOnly: 0 });
    assert.equal(db.sqlite.prepare(`SELECT COUNT(*) n FROM picked_articles WHERE article_id='a1'`).get().n, 0);

    // 오늘 보고가 아직 없으면 건너뜀
    report.reports[0].date = '2026-12-02';
    assert.deepEqual(await importCeoPicks(env, { now: now + 86400000 }), { skipped: 'NO_REPORT_YET', date: '2026-12-04' });
  } finally {
    globalThis.fetch = realFetch;
  }
});
