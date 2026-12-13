import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUsageAlert, findAlerts } from '../src/usageAlert.js';

const usage = (read, extra = {}) => ({ measured: true, day: '2026-12-14', d1RowsRead: read, d1RowsWritten: 0, kvWrites: 0, ...extra });
function env() {
  const store = new Map();
  return { RSS_CACHE: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => store.set(k, v) } };
}

test('50% 미만이면 알림 없음, 50·70%를 처음 넘을 때만', () => {
  assert.equal(findAlerts(usage(2_400_000)).length, 0);
  assert.equal(findAlerts(usage(2_600_000))[0].level, 50);
  assert.equal(findAlerts(usage(2_600_000), { d1RowsRead: 50 }).length, 0);
  assert.equal(findAlerts(usage(3_600_000), { d1RowsRead: 50 })[0].level, 70);
  assert.equal(findAlerts(usage(0, { kvWrites: 800 }))[0].level, 70);
});

test('같은 날 같은 단계는 한 번만 보내고, 모두 실패하면 다음에 다시', async () => {
  const e = env();
  const sent = [];
  let ok = false;
  const notify = async (_, p) => (sent.push(p), { targets: 1, sent: ok ? 1 : 0 });
  const run = (n) => checkUsageAlert(e, { fetchUsage: async () => usage(n), notify });
  await run(2_600_000);
  ok = true;
  await run(2_700_000);
  await run(2_800_000);
  await run(3_600_000);
  assert.equal(sent.length, 3);
  assert.match(sent[2].title, /70%/);
});
