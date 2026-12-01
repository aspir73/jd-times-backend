import test from 'node:test';
import assert from 'node:assert/strict';
import { CeoReportError, getCeoReport } from '../src/ceoReport.js';

function memoryKv() {
  const store = new Map();
  return {
    store,
    get: async (k, type) => (store.has(k) ? (type === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null),
    put: async (k, v) => void store.set(k, v),
  };
}

const REPORTS = [{ date: '2026-12-01', items: [{ rank: 1, title: 'A', verified: true }] }];

test('ceo report: not configured', async () => {
  await assert.rejects(getCeoReport({}), (e) => e instanceof CeoReportError && e.code === 'CEO_REPORT_NOT_CONFIGURED');
});

test('ceo report: posts action with token, caches, force bypasses cache', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ ok: true, version: 2, spreadsheetUrl: 'https://sheet', reports: REPORTS });
  };
  const env = { EXPORT_WEBHOOK_URL: 'https://script/exec', EXPORT_WEBHOOK_TOKEN: 'tok', RSS_CACHE: memoryKv() };
  try {
    const r = await getCeoReport(env, { days: '3' });
    assert.deepEqual(calls[0], { token: 'tok', action: 'ceoReport', days: 3 });
    assert.deepEqual(r.reports, REPORTS);
    assert.equal(r.spreadsheetUrl, 'https://sheet');
    await getCeoReport(env, { days: 3 });
    assert.equal(calls.length, 1); // 캐시
    await getCeoReport(env, { days: 3, force: true });
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ceo report: old Apps Script (no reports field) → APPS_SCRIPT_OUTDATED; script error → CEO_REPORT_FAILED', async () => {
  const realFetch = globalThis.fetch;
  const env = { EXPORT_WEBHOOK_URL: 'https://script/exec', EXPORT_WEBHOOK_TOKEN: 'tok' };
  try {
    globalThis.fetch = async () => Response.json({ ok: true, appended: 0, skipped: 0 });
    await assert.rejects(getCeoReport(env), (e) => e.code === 'APPS_SCRIPT_OUTDATED');
    globalThis.fetch = async () => Response.json({ ok: false, error: 'BAD_TOKEN' });
    await assert.rejects(getCeoReport(env), (e) => e.code === 'CEO_REPORT_FAILED' && /BAD_TOKEN/.test(e.message));
  } finally {
    globalThis.fetch = realFetch;
  }
});
