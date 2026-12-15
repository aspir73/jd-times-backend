import test from 'node:test';
import assert from 'node:assert/strict';
import { getTodayDashboard, attachInsights, freshMsAt, tagChinaForeign } from '../src/todayDashboard.js';

function fakeKv() {
  const store = new Map();
  return { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => store.set(k, v), store };
}

const ENV = { EXPORT_WEBHOOK_URL: 'https://script.google.com/x/exec', EXPORT_WEBHOOK_TOKEN: 'secret' };

test('today dashboard: reads the latest run via Apps Script and caches it', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  let posted;
  const run = { generatedAt: '2026-12-07 07:30', summary: ['한 줄'], top: [{ title: 'A' }], sections: [] };
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'ceoReport') return Response.json({ ok: true, reports: [] });
    calls++;
    posted = body;
    return Response.json({ ok: true, runs: [run], spreadsheetUrl: 'https://docs.google.com/x' });
  };
  try {
    const kv = fakeKv();
    const r = await getTodayDashboard({ ...ENV, RSS_CACHE: kv });
    assert.equal(posted.action, 'todayDashboard');
    assert.equal(posted.token, 'secret');
    assert.deepEqual(r.run, run);
    assert.deepEqual(r.runs, [run]);
    assert.ok(posted.runs > 1); // 회차 탭용 최근 회차
    await getTodayDashboard({ ...ENV, RSS_CACHE: kv });
    assert.equal(calls, 1); // 캐시
    await getTodayDashboard({ ...ENV, RSS_CACHE: kv }, { force: true });
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('today dashboard: empty sheet → run null; old Apps Script → APPS_SCRIPT_OUTDATED; not configured', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => Response.json({ ok: true, runs: [] });
    assert.equal((await getTodayDashboard(ENV)).run, null);

    globalThis.fetch = async () => Response.json({ ok: true, appended: 0, skipped: 0 });
    await assert.rejects(getTodayDashboard(ENV), (e) => e.code === 'APPS_SCRIPT_OUTDATED');

    await assert.rejects(getTodayDashboard({}), (e) => e.code === 'CEO_REPORT_NOT_CONFIGURED');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('today dashboard: stale copy is returned at once and refreshed in the background', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    if (JSON.parse(init.body).action === 'ceoReport') return Response.json({ ok: true, reports: [] });
    calls++;
    return Response.json({ ok: true, runs: [{ generatedAt: `run-${calls}` }] });
  };
  try {
    const kv = fakeKv();
    const t0 = Date.now();
    const first = await getTodayDashboard({ ...ENV, RSS_CACHE: kv }, { now: t0 });
    assert.equal(first.run.generatedAt, 'run-1');
    assert.equal(first.stale, false);

    // 신선 기간(회차 시간대 5분, 그 밖 1시간)이 지남 → 저장본(run-1)을 바로 주고, 뒤에서 새로 읽음
    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    const stale = await getTodayDashboard({ ...ENV, RSS_CACHE: kv }, { now: t0 + 2 * 3600 * 1000, ctx });
    assert.equal(stale.run.generatedAt, 'run-1');
    assert.equal(stale.stale, true);
    await Promise.all(pending);
    assert.equal(calls, 2);

    const fresh = await getTodayDashboard({ ...ENV, RSS_CACHE: kv }, { ctx });
    assert.equal(fresh.run.generatedAt, 'run-2');
    assert.equal(fresh.stale, false);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('today dashboard: Top 10 items get the CEO 보고 insight by article id and date', async () => {
  const runs = [
    { generatedAt: '2026-12-07 16:38', top: [{ articleId: 'a1', title: 'A' }, { articleId: 'a2', title: 'B' }, { title: 'no id' }] },
    { generatedAt: '2026-12-06 16:30', top: [{ articleId: 'a1', title: 'A old' }] },
  ];
  const reports = [
    { date: '2026-12-07', items: [{ articleId: 'a1', summary: '줄1\n줄2\n줄3', reason: '전략적 시사점: 삼성은 이렇다.', verified: true }] },
    { date: '2026-12-06', items: [{ articleId: 'a1', summary: '어제', reason: '전략적 시사점: 어제 시사점', verified: false }] },
  ];
  const out = attachInsights(runs, reports);
  assert.deepEqual(out[0].top[0].insight, { core: '줄1\n줄2\n줄3', implication: '삼성은 이렇다.', verified: true });
  assert.equal(out[0].top[1].insight, undefined);
  assert.equal(out[0].top[2].insight, undefined);
  assert.equal(out[1].top[0].insight.core, '어제');
  assert.deepEqual(attachInsights(runs, null)[0].top[0], { articleId: 'a1', title: 'A' });
});

test('today dashboard: re-reads every 5 min only around run times, hourly otherwise (KV write quota)', () => {
  const kst = (t) => Date.parse(`2026-12-08T${t}:00+09:00`);
  assert.equal(freshMsAt(kst('07:20')), 5 * 60 * 1000);
  assert.equal(freshMsAt(kst('12:59')), 5 * 60 * 1000);
  assert.equal(freshMsAt(kst('16:45')), 5 * 60 * 1000);
  assert.equal(freshMsAt(kst('10:00')), 60 * 60 * 1000);
  assert.equal(freshMsAt(kst('23:00')), 60 * 60 * 1000);
});

test('tagChinaForeign: 중국 외신 말머리를 [외신_중국]으로 통일', () => {
  assert.equal(tagChinaForeign({ title: '[중국] 화웨이, 신제품', link: 'https://www.ithome.com/1' }).title, '[외신_중국] 화웨이, 신제품');
  assert.equal(
    tagChinaForeign({ title: '[외신] 중국 AI 기업들, 보안 강화', link: 'https://www.globaltimes.cn/page/1.shtml' }).title,
    '[외신_중국] 중국 AI 기업들, 보안 강화'
  );
  const us = { title: '[외신] 엔비디아, 중국 수출', link: 'https://techcrunch.com/x' };
  assert.deepEqual(tagChinaForeign(us), us); // 중국을 다뤄도 미국 매체면 그대로
  const kr = { title: '삼성전자 인수', link: 'https://news.samsung.com/kr/x' };
  assert.deepEqual(tagChinaForeign(kr), kr);
  assert.equal(tagChinaForeign({ title: '[외신] x', link: 'not a url' }).title, '[외신] x');
});

test('stripInsights: 회원용은 Top 10의 전략 인사이트를 뺀다', async () => {
  const { stripInsights } = await import('../src/todayDashboard.js');
  const data = {
    run: { top: [{ articleId: 'a', insight: { core: 'x' } }] },
    runs: [{ top: [{ articleId: 'a', insight: { core: 'x' } }, { articleId: 'b' }], sections: [1] }],
  };
  const out = stripInsights(data);
  assert.equal('insight' in out.runs[0].top[0], false);
  assert.equal(out.runs[0].top[0].articleId, 'a');
  assert.deepEqual(out.runs[0].sections, [1]);
  assert.equal('insight' in out.run.top[0], false);
  assert.equal('insight' in data.runs[0].top[0], true); // 원본은 그대로
});
