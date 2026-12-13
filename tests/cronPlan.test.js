import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CRON, planCronRun } from '../src/cronPlan.js';

// KST 'YYYY-MM-DD HH:mm' → epoch ms
const kst = (s) => Date.parse(s.replace(' ', 'T') + ':00+09:00');

test('cron: wrangler.toml has exactly the one CRON string', () => {
  const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  const m = toml.match(/^crons\s*=\s*\[(.*)\]/m);
  assert.deepEqual(JSON.parse(`[${m[1]}]`), [CRON]);
});

test('cron plan: a weekday matches the old four-cron schedule', () => {
  // 2026-12-08 화요일
  const day = '2026-12-08';
  const expect = {
    '00:00': 'collect', '00:30': 'none', '01:00': 'decode', '03:00': 'collect', '05:00': 'decode',
    '06:00': 'collect', '06:30': 'collect', '07:00': 'collect', '07:30': 'collect', '08:00': 'collect', '08:30': 'collect',
    '09:00': 'collect', '09:30': 'collect', '10:00': 'collect', '10:30': 'decode', '11:00': 'collect', '11:30': 'none', '12:30': 'decode', '13:30': 'none', '14:30': 'decode', '15:30': 'decode', '16:30': 'none',
    '18:00': 'collect', '19:00': 'decode', '20:00': 'decode', '20:30': 'decode', '21:00': 'collect', '22:00': 'decode', '23:30': 'none',
  };
  for (const [t, work] of Object.entries(expect)) assert.equal(planCronRun(kst(`${day} ${t}`)).work, work, t);
});

test('cron plan: weekend collects every 3 hours outside the morning window', () => {
  const day = '2026-12-12'; // 토요일
  assert.equal(planCronRun(kst(`${day} 11:00`)).work, 'decode');
  assert.equal(planCronRun(kst(`${day} 12:00`)).work, 'collect');
  assert.equal(planCronRun(kst(`${day} 07:30`)).work, 'collect');
  assert.equal(planCronRun(kst(`${day} 16:00`)).work, 'decode');
});

test('cron plan: exports and marker reset happen at the right runs only', () => {
  const day = '2026-12-08';
  const runs = [];
  for (let min = 0; min < 24 * 60; min += 30) {
    const t = `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
    const p = planCronRun(kst(`${day} ${t}`));
    if (p.dailyExport) runs.push(`daily ${t}`);
    if (p.intradayExport) runs.push(`intraday ${t}`);
    if (p.markerReset) runs.push(`reset ${t}`);
  }
  assert.deepEqual(runs, ['reset 00:00', 'intraday 05:00', 'daily 06:30', 'intraday 09:00', 'intraday 10:00', 'intraday 11:00', 'intraday 12:00', 'intraday 13:00', 'intraday 15:00', 'intraday 16:00', 'intraday 21:00']);
  // RSS KV 캐시는 하루 4번만 쓴다 (KV 쓰기 한도)
  const cacheRuns = [];
  for (let min = 0; min < 24 * 60; min += 30) {
    const t = `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
    if (planCronRun(kst(`${day} ${t}`)).rssCacheWrite) cacheRuns.push(t);
  }
  assert.deepEqual(cacheRuns, ['00:00', '06:00', '12:00', '18:00']);
  // 06:30 내보내기 회차는 수집도 한다
  assert.equal(planCronRun(kst(`${day} 06:30`)).work, 'collect');
});

test('cron plan: the half hour before each daytime export decodes only, every day', () => {
  for (const day of ['2026-12-08', '2026-12-12']) {
    for (const t of ['10:30', '12:30', '14:30', '15:30', '20:30']) {
      const p = planCronRun(kst(`${day} ${t}`));
      assert.equal(p.work, 'decode', `${day} ${t}`);
      assert.equal(p.intradayExport, false);
      assert.equal(p.dailyExport, false);
    }
    assert.equal(planCronRun(kst(`${day} 11:30`)).work, 'none');
    assert.equal(planCronRun(kst(`${day} 13:30`)).work, 'none');
  }
});
