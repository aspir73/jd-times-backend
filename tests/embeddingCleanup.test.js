import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { clearOldEmbeddings } from '../src/db.js';
import { planCronRun } from '../src/cronPlan.js';

function fakeDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE archived_articles (article_id TEXT PRIMARY KEY, title TEXT, embedding TEXT, first_seen_at DATETIME)`);
  const ins = sqlite.prepare('INSERT INTO archived_articles VALUES (?,?,?,?)');
  ins.run('old1', 't', '[1,2]', "2000-01-01 00:00:00");
  ins.run('old2', 't', '[1,2]', "2000-01-02 00:00:00");
  ins.run('old3', 't', null, "2000-01-02 00:00:00");
  ins.run('new1', 't', '[1,2]', new Date().toISOString().slice(0, 19).replace('T', ' '));
  const db = {
    prepare: (sql) => ({ bind: (...a) => ({ run: async () => ({ meta: { changes: sqlite.prepare(sql).run(...a).changes } }) }) }),
  };
  return { db, sqlite };
}

test('clearOldEmbeddings nulls only embeddings older than 3 days, honoring the limit', async () => {
  const { db, sqlite } = fakeDb();
  assert.deepEqual(await clearOldEmbeddings(db, { limit: 1 }), { cleared: 1 });
  assert.deepEqual(await clearOldEmbeddings(db), { cleared: 1 });
  assert.deepEqual(await clearOldEmbeddings(db), { cleared: 0 });
  const left = sqlite.prepare('SELECT article_id FROM archived_articles WHERE embedding IS NOT NULL').all();
  assert.deepEqual(left.map((r) => r.article_id), ['new1']);
});

test('embedding cleanup runs once a day at 00:00 KST', () => {
  const hits = [];
  for (let t = Date.parse('2026-12-11T15:00:00Z'); t < Date.parse('2026-12-12T15:00:00Z'); t += 30 * 60000) {
    if (planCronRun(t).embeddingCleanup) hits.push(new Date(t + 9 * 3600000).toISOString().slice(11, 16));
  }
  assert.deepEqual(hits, ['00:00']);
});
