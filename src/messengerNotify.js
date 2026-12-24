/**
 * 사내 메신저(Incoming Webhook)로 '꼭 볼 기사' 자동 전송 (2026-12-21 사용자 요청: 하루 3번).
 *
 * - 회차(07:00·12:30·16:30)를 Claude 예약 작업이 시트에 채운 뒤, Cron이 대시보드에서 새 회차를 찾아 한 번만 보낸다.
 * - 메시지 모양은 앱의 '복사' 버튼과 같다 (머리말 → 구분선 → 제목/요약 줄/짧은 링크).
 * - 웹훅 주소는 비밀값 MESSENGER_WEBHOOK_URL (저장소·로그에 쓰지 않는다). 없으면 아무것도 하지 않는다.
 * - KV 쓰기는 실제로 보낸 때만(하루 최대 3번). 이미 보낸 회차는 KV 읽기 1번으로 끝낸다.
 */
import { stripTracking } from './shortLink.js';
import { isForeignTitle, translateTitleIfForeign } from './utils/translateTitle.js';

export const SENT_KEY = 'messenger_sent:v1';
export const SHARE_BASE = 'https://news.lifedeck.dev';
export const MESSAGE_DIVIDER = '━━━━━━━━━━━━━';
const MAX_SUMMARY_LINES = 3;
const FRESH_RUN_MS = 3 * 3600 * 1000; // 이보다 오래된 회차는 보내지 않는다 (늦게 켜져 옛 회차를 보내는 것 방지)
const RUN_STARTS = [7 * 60, 12 * 60 + 30, 16 * 60 + 30]; // 회차 예약 작업 시작 (KST 분)
const SENT_KEEP_SECONDS = 3 * 24 * 3600;
const MAX_TEXT = 3800; // 메신저 한 메시지 길이 한도를 모르므로 보수적으로 자른다

// 앱 TodayDashboard.jsx의 SLOTS와 같은 구간 (분)
const SLOTS = [
  { label: '07:00', start: 0, end: 10 * 60 },
  { label: '12:30', start: 10 * 60, end: 14 * 60 + 30 },
  { label: '16:30', start: 14 * 60 + 30, end: 24 * 60 },
];

function parseKst(value) {
  const m = /^(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2})/.exec(value || '');
  return m ? { date: m[1], minutes: Number(m[2]) * 60 + Number(m[3]) } : null;
}

export function slotLabelOf(generatedAt) {
  const p = parseKst(generatedAt);
  return (p && SLOTS.find((s) => p.minutes >= s.start && p.minutes < s.end)?.label) || '';
}

export function summaryLines(summary) {
  return String(summary || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-•·*▪▶]|\d+[.)])\s*/, '').trim())
    .filter(Boolean)
    .slice(0, MAX_SUMMARY_LINES);
}

export function linkOf(item, runCode) {
  if (item.shortId) return `${SHARE_BASE}/s/${item.shortId}${/^\d{4}$/.test(runCode || '') ? `?r=${runCode}` : ''}`;
  return stripTracking(item.link || '');
}

/** 굵은 글씨(마크다운 **) — 머리말과 기사 제목에만 쓴다 (2026-12-22 사용자 요청). 제목 안의 * 는 서식을 깨므로 뺀다 */
export function bold(text) {
  const t = String(text || '').replace(/\*/g, '').trim();
  return t ? `**${t}**` : '';
}

/** 회차 한 건 → 메시지 본문 (앱 복사 포맷과 같고, 머리말·제목만 굵게) */
export function formatRunMessage(run) {
  const p = parseKst(run.generatedAt);
  const [, mo, d] = (p?.date || '').split('-').map(Number);
  const slot = slotLabelOf(run.generatedAt);
  const head = bold(`JD Times ${mo}/${d} ${slot} 기준`);
  const runCode = slot.replace(':', '');
  const blocks = (run.top || []).map((item) =>
    [bold(item.title), ...summaryLines(item.summary).map((l) => `- ${l}`), linkOf(item, runCode)].filter(Boolean).join('\n')
  );
  const text = [head, MESSAGE_DIVIDER, blocks.join('\n\n')].join('\n');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

/** KST 날짜 'YYYY-MM-DD' */
function kstDate(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function kstMinutes(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** 순수 함수: 지금 보낼 회차 (오늘 것·3시간 안·아직 안 보낸 것 중 가장 최근), 없으면 null */
export function pickRunToSend(runs, sentId, now = Date.now()) {
  const today = kstDate(now);
  const nowMin = kstMinutes(now);
  return (
    (runs || [])
      .filter((r) => r?.generatedAt && r.generatedAt.startsWith(today) && Array.isArray(r.top) && r.top.length && r.generatedAt !== sentId)
      .filter((r) => {
        const p = parseKst(r.generatedAt);
        return p && nowMin - p.minutes >= 0 && nowMin - p.minutes <= FRESH_RUN_MS / 60000;
      })
      .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0] || null
  );
}

const EMPTY_RUN_MIN_AGE_MIN = 20; // 시트에 쓰는 도중의 회차를 빈 회차로 오해하지 않도록 이만큼 지난 뒤에만 본다

/** 순수 함수: 오늘 올라왔고 꼭 볼 기사가 비어 있는, 아직 알리지 않은 가장 최근 회차 (없으면 null) */
export function pickEmptyRun(runs, sentId, now = Date.now()) {
  const today = kstDate(now);
  const nowMin = kstMinutes(now);
  return (
    (runs || [])
      .filter((r) => r?.generatedAt && r.generatedAt.startsWith(today) && r.generatedAt !== sentId && slotLabelOf(r.generatedAt))
      .filter((r) => !Array.isArray(r.top) || r.top.length === 0)
      .filter((r) => {
        const p = parseKst(r.generatedAt);
        const age = p ? nowMin - p.minutes : -1;
        return age >= EMPTY_RUN_MIN_AGE_MIN && age <= FRESH_RUN_MS / 60000;
      })
      .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0] || null
  );
}

export function formatEmptyRunMessage(run) {
  const p = parseKst(run.generatedAt);
  const [, mo, d] = (p?.date || '').split('-').map(Number);
  const head = bold(`JD Times ${mo}/${d} ${slotLabelOf(run.generatedAt)} 기준`);
  return [head, MESSAGE_DIVIDER, '이번 회차는 꼭 볼 기사로 선정된 기사가 없습니다. (선정 기준을 넘는 기사 없음 또는 선정 작업 점검 필요)'].join('\n');
}

/**
 * 보내기 직전 안전장치: 제목이 번역 안 된 외신(한글 없는 영문·한자)이면 번역해서 '[외신] …'으로 보낸다.
 * 예약 작업이 가끔 영문 제목을 그대로 올린다 (2026-12-22 12:30 회차 — 사용자 요청). 번역 실패 시 원래 제목 유지.
 * 번역할 제목이 있을 때만 AI를 부른다 (보통 0건).
 */
export async function withKoreanTitles(env, run, translate = translateTitleIfForeign) {
  const top = run?.top || [];
  if (!env?.AI || !top.some((it) => isForeignTitle(it?.title))) return run;
  const titles = await Promise.all(top.map((it) => (isForeignTitle(it?.title) ? translate(env.AI, it.title) : it.title)));
  return { ...run, top: top.map((it, i) => ({ ...it, title: titles[i] || it.title })) };
}

/** 웹훅으로 글 보내기 — 형식은 {"text": "..."} (메신저가 다르면 여기만 바꾼다) */
export async function postToMessenger(env, text, fetchFn = fetch) {
  const res = await fetchFn(env.MESSENGER_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const body = await res.text().catch(() => '');
  return { ok: res.ok, status: res.status, body: body.slice(0, 200) };
}

/**
 * Cron에서 부른다. 보낼 새 회차가 있으면 한 번 보내고 KV에 기록한다.
 * @param {object} deps - { getDashboard(env) → {runs}, fetchFn } (테스트용 주입)
 */
export async function sendLatestRunToMessenger(env, { now = Date.now(), getDashboard, fetchFn = fetch } = {}) {
  if (!env.MESSENGER_WEBHOOK_URL || !env.RSS_CACHE) return { skipped: 'NOT_CONFIGURED' };
  const sentId = await env.RSS_CACHE.get(SENT_KEY);
  // 이미 이 시간대(07:00·12:30·16:30 이후) 회차를 보냈으면 대시보드를 읽지 않고 끝낸다 (재시도 틱의 KV 쓰기·시트 읽기 방지)
  const sent = parseKst(sentId);
  const winStart = [...RUN_STARTS].reverse().find((s) => s <= kstMinutes(now));
  if (sent && sent.date === kstDate(now) && winStart !== undefined && sent.minutes >= winStart) return { skipped: 'ALREADY_SENT', sent: sentId };
  const dash = await getDashboard(env);
  const run = pickRunToSend(dash?.runs, sentId, now);
  if (!run) {
    // 안전장치: 회차는 올라왔는데 '오늘의 뉴스'(꼭 볼 기사)가 비었으면 알림 한 줄을 보내고 기록한다 (2026-12-24 16:30 회차가 비어 아무 말 없이 건너뛴 일)
    const empty = pickEmptyRun(dash?.runs, sentId, now);
    if (!empty) return { skipped: 'NO_NEW_RUN' };
    const result = await postToMessenger(env, formatEmptyRunMessage(empty), fetchFn);
    if (!result.ok) return { error: 'WEBHOOK_FAILED', status: result.status, body: result.body };
    await env.RSS_CACHE.put(SENT_KEY, empty.generatedAt, { expirationTtl: SENT_KEEP_SECONDS });
    return { sent: empty.generatedAt, items: 0, empty: true, status: result.status };
  }
  const result = await postToMessenger(env, formatRunMessage(await withKoreanTitles(env, run)), fetchFn);
  if (!result.ok) return { error: 'WEBHOOK_FAILED', status: result.status, body: result.body };
  await env.RSS_CACHE.put(SENT_KEY, run.generatedAt, { expirationTtl: SENT_KEEP_SECONDS });
  return { sent: run.generatedAt, items: run.top.length, status: result.status };
}

/**
 * 어드민이 고른 회차를 지금 보낸다 (시험·다시 보내기용). 자동 전송 기록(KV)은 건드리지 않는다.
 * @param {{slot: '07:00'|'12:30'|'16:30', date?: 'YYYY-MM-DD'}} opts - date 기본값은 오늘(KST)
 */
export async function sendSlotToMessenger(env, { slot, date, now = Date.now(), getDashboard, fetchFn = fetch } = {}) {
  if (!env.MESSENGER_WEBHOOK_URL) return { error: 'MESSENGER_NOT_CONFIGURED' };
  if (!SLOTS.some((s) => s.label === slot)) return { error: 'INVALID_SLOT' };
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : kstDate(now);
  const dash = await getDashboard(env);
  const run = (dash?.runs || [])
    .filter((r) => r?.generatedAt?.startsWith(day) && slotLabelOf(r.generatedAt) === slot && Array.isArray(r.top) && r.top.length)
    .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0];
  if (!run) return { error: 'RUN_NOT_FOUND', day, slot };
  const result = await postToMessenger(env, formatRunMessage(await withKoreanTitles(env, run)), fetchFn);
  return { ...result, generatedAt: run.generatedAt, items: run.top.length };
}
