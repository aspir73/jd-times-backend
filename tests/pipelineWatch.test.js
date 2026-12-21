import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, diffState, roundsToCheck, checkPipeline, formatPush, STATE_KEY } from '../src/pipelineWatch.js';
import { planCronRun } from '../src/cronPlan.js';

const kst = (s) => Date.parse(s.replace(' ', 'T') + ':00+09:00');
const okFeeds = (now) => Array.from({ length: 10 }, (_, i) => ({ title: `f${i}`, last_fetch_at: now - 30 * 60000, last_fetch_ok: 1 }));
const healthy = (now) => ({ feeds: okFeeds(now), decode: { stuck: 0, oldest: null, gaveUp: 0 }, nas: { configured: true, ok: true }, app: { ok: true } });

function kvEnv() {
  const store = new Map();
  return { store, RSS_CACHE: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => store.set(k, v) } };
}

test('정상이면 문제 없음', () => {
  const now = kst('2026-12-22 14:30');
  assert.deepEqual(evaluate(healthy(now), now), []);
});

test('12/21과 같은 변환 정지(시도 0번 기사가 쌓임)를 잡는다', () => {
  const now = kst('2026-12-21 12:30');
  const s = { ...healthy(now), decode: { stuck: 140, oldest: '2026-12-20 21:10:00', gaveUp: 0 } };
  const p = evaluate(s, now);
  assert.equal(p.length, 1);
  assert.equal(p[0].key, 'decode_stuck');
  assert.match(p[0].title, /변환 멈춤.*140/);
  assert.match(p[0].detail, /6시간 전/);
});

test('수집 정지·피드 대량 실패·NAS·앱·D1·시트', () => {
  const now = kst('2026-12-22 14:30');
  const feeds = okFeeds(now).map((f, i) => ({ ...f, last_fetch_at: now - 5 * 3600000, last_fetch_ok: i < 5 ? 0 : 1, last_fetch_error: 'NAS_RSS_BATCH_502' }));
  const keys = evaluate({ feeds, decode: { stuck: 0, gaveUp: 40 }, nas: { configured: true, ok: false, error: 'HTTP 530' }, app: { ok: false, error: 'HTTP 500' }, sheetError: 'APPS_SCRIPT_TIMEOUT' }, now).map((p) => p.key);
  assert.deepEqual(keys.sort(), ['app', 'collect', 'decode_gaveup', 'feeds', 'nas', 'sheet'].sort());
  assert.deepEqual(evaluate({ d1Error: 'D1_ERROR' }, now).map((p) => p.key), ['d1']);
});

test('회차 확인 시간: 시작 55분 뒤부터 3시간', () => {
  assert.deepEqual(roundsToCheck(kst('2026-12-22 07:30')).map((r) => r.label), []);
  assert.deepEqual(roundsToCheck(kst('2026-12-22 08:00')).map((r) => r.label), ['07:00']);
  assert.deepEqual(roundsToCheck(kst('2026-12-22 13:30')).map((r) => r.label), ['12:30']);
  assert.deepEqual(roundsToCheck(kst('2026-12-22 17:30')).map((r) => r.label), ['16:30']);
  assert.deepEqual(roundsToCheck(kst('2026-12-22 21:00')).map((r) => r.label), []);
});

test('새 문제는 한 번 알리고, 6시간 뒤 다시, 사라지면 복구 알림', () => {
  const t0 = kst('2026-12-22 08:30');
  const p = [{ key: 'nas', title: 'NAS 릴레이 응답 없음', detail: '' }];
  let r = diffState({ active: {} }, p, t0);
  assert.equal(r.toAlert.length, 1);
  r = diffState(r.next, p, t0 + 3600000);
  assert.equal(r.toAlert.length, 0);
  assert.equal(r.changed, false);
  r = diffState(r.next, p, t0 + 6 * 3600000);
  assert.equal(r.toAlert[0].repeat, true);
  r = diffState(r.next, [], t0 + 7 * 3600000);
  assert.equal(r.recovered.length, 1);
  assert.deepEqual(r.next.active, {});
  assert.match(formatPush([], r.recovered).title, /복구/);
});

test('회차 문제는 확인 창이 지나도 복구로 알리지 않고, 정각 틱(회차만)은 다른 문제를 건드리지 않는다', () => {
  const t0 = kst('2026-12-22 08:00');
  let r = diffState({ active: {} }, [{ key: 'round:2026-12-22 07:00', title: '07:00 회차 없음', windowed: true }, { key: 'nas', title: 'NAS' }], t0);
  r = diffState(r.next, [], t0 + 4 * 3600000, (k) => k.startsWith('round:'));
  assert.equal(r.recovered.length, 0);
  assert.ok(r.next.active.nas);
  assert.ok(r.next.active['round:2026-12-22 07:00']);
});

test('checkPipeline: 회차가 시트에 없으면 어드민에게만 푸시하고 상태 저장', async () => {
  const e = kvEnv();
  const sent = [];
  const notify = async (_, payload, opts) => (sent.push({ payload, opts }), { targets: 1, sent: 1 });
  const now = kst('2026-12-22 08:00');
  const r = await checkPipeline(e, {
    now,
    roundsOnly: true,
    notify,
    getDashboard: async () => ({ runs: [{ generatedAt: '2026-12-21 16:34' }] }),
  });
  assert.deepEqual(r.problems, ['round:2026-12-22 07:00']);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].opts.adminOnly, true);
  assert.match(sent[0].payload.body, /07:00 꼭 볼 기사 회차/);
  assert.ok(e.store.has(STATE_KEY));
  // 회차가 있으면 문제 없음
  const r2 = await checkPipeline(kvEnv(), { now, roundsOnly: true, notify, getDashboard: async () => ({ runs: [{ generatedAt: '2026-12-22 07:01' }] }) });
  assert.deepEqual(r2.problems, []);
});

test('푸시가 모두 실패하면 상태를 저장하지 않아 다음에 다시 보낸다', async () => {
  const e = kvEnv();
  const now = kst('2026-12-22 14:30');
  const snapshot = { ...healthy(now), nas: { configured: false } };
  const r = await checkPipeline(e, { now, snapshot, notify: async () => ({ targets: 2, sent: 0 }) });
  assert.equal(r.saved, false);
  assert.equal(e.store.has(STATE_KEY), false);
});

test('cronPlan: 30분 틱은 전체 점검, 정각은 회차만', () => {
  assert.equal(planCronRun(kst('2026-12-22 14:30')).pipelineWatch, 'full');
  assert.equal(planCronRun(kst('2026-12-22 08:00')).pipelineWatch, 'rounds');
});
