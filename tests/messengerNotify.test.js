import test from 'node:test';
import assert from 'node:assert/strict';
import { withKoreanTitles, formatRunMessage, pickRunToSend, sendLatestRunToMessenger, slotLabelOf } from '../src/messengerNotify.js';
import { planCronRun } from '../src/cronPlan.js';

const kst = (s) => Date.parse(`${s.replace(' ', 'T')}:00+09:00`);
const run = (generatedAt, top = [{ title: '제목', summary: '- 요약1\n- 요약2', shortId: 'abc1234567', link: 'https://x.test/a?utm_source=z' }]) => ({ generatedAt, top });

test('메시지는 앱 복사 포맷과 같고 머리말·제목만 굵다', () => {
  const text = formatRunMessage(run('2026-12-21 16:35', [
    { title: '[외신] 제목', summary: '요약 하나\n요약 둘', shortId: 'abc1234567', link: 'https://x.test/a' },
    { title: '짧은 링크 없음', summary: '', link: 'https://x.test/b?utm_source=z&id=1' },
  ]));
  assert.equal(text, [
    '**JD Times 12/21 16:30 기준**', '━━━━━━━━━━━━━',
    '**[외신] 제목**', '- 요약 하나', '- 요약 둘', 'https://news.lifedeck.dev/s/abc1234567?r=1630', '',
    '**짧은 링크 없음**', 'https://x.test/b?id=1',
  ].join('\n'));
});

test('회차 구간', () => {
  assert.equal(slotLabelOf('2026-12-21 07:04'), '07:00');
  assert.equal(slotLabelOf('2026-12-21 12:40'), '12:30');
});

test('오늘 것·3시간 안·안 보낸 가장 최근 회차만 고른다', () => {
  const now = kst('2026-12-21 07:30');
  assert.equal(pickRunToSend([run('2026-12-21 07:05')], null, now).generatedAt, '2026-12-21 07:05');
  assert.equal(pickRunToSend([run('2026-12-21 07:05')], '2026-12-21 07:05', now), null);
  assert.equal(pickRunToSend([run('2026-12-20 16:35')], null, now), null);
  assert.equal(pickRunToSend([run('2026-12-21 07:05')], null, kst('2026-12-21 11:00')), null);
  assert.equal(pickRunToSend([run('2026-12-21 07:05', [])], null, now), null);
});

function env(store = {}) {
  return { MESSENGER_WEBHOOK_URL: 'https://hook.test/x', RSS_CACHE: { get: async (k) => store[k] ?? null, put: async (k, v) => { store[k] = v; } } };
}

test('새 회차를 한 번만 보내고 기록한다', async () => {
  const store = {};
  const calls = [];
  const fetchFn = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, text: async () => 'ok' }; };
  const getDashboard = async () => ({ runs: [run('2026-12-21 07:05')] });
  const now = kst('2026-12-21 07:30');
  const r1 = await sendLatestRunToMessenger(env(store), { now, getDashboard, fetchFn });
  assert.equal(r1.sent, '2026-12-21 07:05');
  assert.match(calls[0].body.text, /^\*\*JD Times 12\/21 07:00 기준\*\*/);
  const r2 = await sendLatestRunToMessenger(env(store), { now: kst('2026-12-21 08:00'), getDashboard, fetchFn });
  assert.equal(r2.skipped, 'ALREADY_SENT');
  assert.equal(calls.length, 1);
});

test('웹훅 실패하면 기록하지 않아 다음 틱에 다시 시도한다', async () => {
  const store = {};
  const fetchFn = async () => ({ ok: false, status: 500, text: async () => 'bad' });
  const r = await sendLatestRunToMessenger(env(store), { now: kst('2026-12-21 07:30'), getDashboard: async () => ({ runs: [run('2026-12-21 07:05')] }), fetchFn });
  assert.equal(r.error, 'WEBHOOK_FAILED');
  assert.deepEqual(store, {});
});

test('비밀값이 없으면 아무것도 하지 않는다', async () => {
  const r = await sendLatestRunToMessenger({ RSS_CACHE: {} }, { getDashboard: async () => { throw new Error('호출되면 안 됨'); } });
  assert.equal(r.skipped, 'NOT_CONFIGURED');
});

test('Cron 확인 시각은 07:30·08:00·08:30, 13:00~14:00, 17:00~18:00', () => {
  const day = '2026-12-21';
  const hits = [];
  for (let m = 0; m < 24 * 60; m += 30) {
    const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    if (planCronRun(kst(`${day} ${t}`)).messengerSend) hits.push(t);
  }
  assert.deepEqual(hits, ['07:30', '08:00', '08:30', '13:00', '13:30', '14:00', '17:00', '17:30', '18:00']);
});

import { sendSlotToMessenger } from '../src/messengerNotify.js';

test('어드민이 고른 회차를 기록 없이 보낸다', async () => {
  const store = {};
  const calls = [];
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body).text); return { ok: true, status: 200, text: async () => '' }; };
  const getDashboard = async () => ({ runs: [run('2026-12-21 12:35'), run('2026-12-21 07:05')] });
  const now = kst('2026-12-21 13:10');
  const r = await sendSlotToMessenger(env(store), { slot: '07:00', now, getDashboard, fetchFn });
  assert.equal(r.generatedAt, '2026-12-21 07:05');
  assert.match(calls[0], /^\*\*JD Times 12\/21 07:00 기준\*\*/);
  assert.deepEqual(store, {});
  assert.equal((await sendSlotToMessenger(env(), { slot: '16:30', now, getDashboard, fetchFn })).error, 'RUN_NOT_FOUND');
  assert.equal((await sendSlotToMessenger(env(), { slot: '99', now, getDashboard, fetchFn })).error, 'INVALID_SLOT');
});

test('번역 안 된 외신 제목은 보내기 전에 번역한다 (한글 제목·AI 없음은 그대로)', async () => {
  const r = run('2026-12-22 12:34', [
    { title: "Your Meta Muse Can Now Make Plans With Your Friend's Muse", summary: '', link: 'https://x.test/a' },
    { title: '[외신] 이미 번역됨', summary: '', link: 'https://x.test/b' },
  ]);
  const calls = [];
  const translate = async (ai, title) => { calls.push(title); return '[외신] 메타 뮤즈, 일정 조율 가능'; };
  const out = await withKoreanTitles({ AI: {} }, r, translate);
  assert.deepEqual(out.top.map((i) => i.title), ['[외신] 메타 뮤즈, 일정 조율 가능', '[외신] 이미 번역됨']);
  assert.equal(calls.length, 1);
  assert.equal((await withKoreanTitles({}, r, translate)), r); // AI 바인딩이 없으면 그대로
  const failing = await withKoreanTitles({ AI: {} }, r, async (ai, title) => title); // 번역 실패 → 원래 제목
  assert.equal(failing.top[0].title, r.top[0].title);
});

test('꼭 볼 기사가 빈 회차는 20분 뒤 알림 한 줄을 보내고 기록한다', async () => {
  const store = {};
  const calls = [];
  const fetchFn = async (url, init) => { calls.push(JSON.parse(init.body).text); return { ok: true, status: 200, text: async () => 'ok' }; };
  const getDashboard = async () => ({ runs: [run('2026-12-24 16:34', [])] });
  // 회차가 막 올라온 때(10분)는 쓰는 도중일 수 있어 기다린다
  const early = await sendLatestRunToMessenger(env(store), { now: kst('2026-12-24 16:44'), getDashboard, fetchFn });
  assert.equal(early.skipped, 'NO_NEW_RUN');
  const r = await sendLatestRunToMessenger(env(store), { now: kst('2026-12-24 17:00'), getDashboard, fetchFn });
  assert.equal(r.empty, true);
  assert.match(calls[0], /^\*\*JD Times 12\/24 16:30 기준\*\*\n━+\n.*선정된 기사가 없습니다/s);
  const again = await sendLatestRunToMessenger(env(store), { now: kst('2026-12-24 17:30'), getDashboard, fetchFn });
  assert.equal(again.skipped, 'ALREADY_SENT');
  assert.equal(calls.length, 1);
});
