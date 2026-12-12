import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSystemStatus, classifyFeedError, usageLevel } from '../src/systemStatus.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const base = () => ({
  now: NOW,
  feeds: [
    { id: 1, title: 'A', rss_url: 'https://news.google.com/rss/search?q=a', last_fetch_at: NOW - 600000, last_fetch_ok: 1, last_fetch_error: null },
    { id: 2, title: 'B', rss_url: 'https://example.com/rss', last_fetch_at: NOW - 600000, last_fetch_ok: 0, last_fetch_error: 'NAS_RSS_BATCH_530' },
  ],
  archive: { total: 1000, newToday: 50 },
  decode: { pending: 5, gaveUp: 0 },
  hourly: [],
  dbBytes: 50 * 1048576,
  probes: { nas: { configured: true, ok: true, ms: 120 }, vercel: { url: 'https://x.test', ok: true, ms: 200 } },
  usage: { measured: false },
  latency: { d1: { ok: true, ms: 5 }, kv: { ok: true, ms: 4 } },
});

test('classifyFeedError and usageLevel', () => {
  assert.equal(classifyFeedError('NAS_RSS_BATCH_530'), 'nas');
  assert.equal(classifyFeedError('HTTP 429'), 'google');
  assert.equal(usageLevel(69), 'ok');
  assert.equal(usageLevel(70), 'warn');
  assert.equal(usageLevel(90), 'down');
  assert.equal(usageLevel(null), 'unknown');
});

test('healthy system is ok and a failing NAS feed is attributed to nas', () => {
  const r = buildSystemStatus(base());
  assert.equal(r.nodes.nas.level, 'ok');
  assert.equal(r.overall, 'ok');
  assert.equal(r.errorCounts.nas, 1);
  assert.equal(r.collect.failing, 1);
});

test('NAS down, stale collection and KV write usage raise levels', () => {
  const b = base();
  b.probes.nas = { configured: true, ok: false, ms: 6000, error: 'aborted' };
  b.feeds[0].last_fetch_at = NOW - 9 * 3600000;
  b.feeds[1].last_fetch_at = NOW - 9 * 3600000;
  b.usage = { measured: true, d1RowsRead: 1, d1RowsWritten: 95000, kvWrites: 930, kvReads: 10, workerRequests: 100, workerErrors: 0 };
  const r = buildSystemStatus(b);
  assert.equal(r.nodes.nas.level, 'down');
  assert.equal(r.nodes.worker.level, 'down');
  assert.equal(r.nodes.kv.level, 'down');
  assert.equal(r.nodes.d1.level, 'down');
  assert.equal(r.overall, 'down');
  assert.ok(r.errors.some((e) => e.component === 'kv' && /930|93/.test(e.title)));
});
