import test from 'node:test';
import assert from 'node:assert/strict';
import { isHourlyCollectRun } from '../src/collectSchedule.js';

// KST 'YYYY-MM-DDTHH' → 그 시각의 epoch ms
const kst = (s) => Date.parse(`${s}:00:00+09:00`);

test('weekday: hourly 11-18 KST, every 3h otherwise; 10:00 left to the 0 1 cron', () => {
  const thu = (h) => isHourlyCollectRun(kst(`2026-12-03T${String(h).padStart(2, '0')}`));
  const collected = [...Array(24).keys()].filter(thu);
  assert.deepEqual(collected, [0, 3, 6, 9, 11, 12, 13, 14, 15, 16, 17, 18, 21]);
});

test('weekend: every 3 hours, same slots as before', () => {
  const sat = (h) => isHourlyCollectRun(kst(`2026-12-05T${String(h).padStart(2, '0')}`));
  assert.deepEqual([...Array(24).keys()].filter(sat), [0, 3, 6, 9, 12, 15, 18, 21]);
});

test('day of week is judged in KST (Mon 00:00 KST is still Sunday in UTC)', () => {
  assert.equal(isHourlyCollectRun(kst('2026-12-07T11')), true); // 월 11시
  assert.equal(isHourlyCollectRun(kst('2026-12-06T11')), false); // 일 11시
});
