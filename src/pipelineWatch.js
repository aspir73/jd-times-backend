/**
 * JD Times 흐름 고장 알림 (2026-12-22 사용자 요청: "전체 흐름 어디라도 문제가 생기면 나한테 알림").
 *
 * 계기: 2026-12-21 링크가 2,202자인 기사 1건 때문에 NAS 릴레이가 변환 묶음 전체를 400으로 거절했고,
 * Worker는 '장애'로 보고 시도 횟수를 올리지 않은 채 매번 멈춰 원문 링크 변환이 15시간 0건이었다.
 * 시스템 현황 화면에는 보였지만 아무도 보고 있지 않았다.
 *
 * 매시 30분 Cron(변환·수집이 거의 없는 틱)에서 흐름을 단계별로 보고, 새 문제가 생기면 어드민 폰으로 푸시를 보낸다.
 *  1) 수집      — 구독 피드의 마지막 수집이 210분 넘게 없음 / 피드 40% 이상 실패
 *  2) NAS 릴레이 — 주소(KV) 없음, /health 두 번 연속 실패
 *  3) 링크 변환  — 수집 90분이 지난 구글 링크가 한 번도 변환 시도되지 않은 채 20건 이상 쌓임 (12/21과 같은 정지)
 *                 / 26시간 안에 3번 다 실패한 기사 30건 이상 (구글이 막는 중일 수 있음)
 *  4) 선정 회차  — 07:00·12:30·16:30 회차가 시작 55분 뒤에도 시트 'Today 대시보드'에 없음 (Claude 예약 작업·Apps Script)
 *  5) 시트 읽기  — Apps Script가 응답하지 않음
 *  6) 앱        — Vercel 앱이 두 번 연속 응답 실패
 *  7) D1        — 조회 실패
 * 무료 한도(D1·KV)는 src/usageAlert.js가 따로 알린다. Worker 자체가 멈추면 이 점검도 멈추므로,
 * 바깥(시트를 읽는 Claude 예약 점검)에서 한 번 더 본다 — docs/HANDOFF.md 참고.
 *
 * 비용: D1 읽기는 인덱스 범위 조회 3개(최근 26시간 기사)라 한 번에 수천 행, 하루 24번.
 * KV 쓰기는 상태가 바뀔 때만(새 문제·복구·6시간 뒤 다시 알림). 시트 읽기는 회차 확인 시간대에만(하루 최대 6번).
 */
import { probeNas, probeVercel } from './systemStatus.js';
import { sendPushToAll } from './webPush.js';
import { STALE_PUB_MS } from './dailyExport.js';

export const STATE_KEY = 'pipeline_watch:v1';
const KST = 9 * 3600 * 1000;
const COLLECT_STALE_MIN = 210; // 야간 수집 간격(3시간) + 여유
const FEED_FAIL_RATIO = 0.4;
const DECODE_STUCK_MIN_AGE_MIN = 90; // 수집 직후 변환이 돌므로 90분이면 한 번은 시도됐어야 한다
export const DECODE_STUCK_COUNT = 20;
export const DECODE_GAVEUP_COUNT = 30;
const REPUSH_MS = 6 * 3600 * 1000; // 문제가 계속되면 6시간마다 다시 알림
// 회차: 예약 작업 시작(KST 분) → 이 시각까지 시트에 없으면 문제. 확인은 마감 후 2시간 동안만 (시트 읽기 절약)
export const ROUNDS = [
  { label: '07:00', start: 7 * 60, end: 10 * 60 },
  { label: '12:30', start: 12 * 60 + 30, end: 14 * 60 + 30 },
  { label: '16:30', start: 16 * 60 + 30, end: 24 * 60 },
];
const ROUND_GRACE_MIN = 55;
const ROUND_CHECK_WINDOW_MIN = 180; // 대시보드는 KV 저장본을 같이 쓰므로(메신저·앱) 대부분 시트를 새로 읽지 않는다

const kstDate = (ms) => new Date(ms + KST).toISOString().slice(0, 10);
const kstMinutes = (ms) => {
  const d = new Date(ms + KST);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const sqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const sqliteUtcToMs = (s) => (s ? Date.parse(`${String(s).replace(' ', 'T')}Z`) : NaN);

/** 지금 확인할 회차 (마감이 지났고 확인 창 안에 있는 것) */
export function roundsToCheck(now) {
  const m = kstMinutes(now);
  return ROUNDS.filter((r) => m >= r.start + ROUND_GRACE_MIN && m < r.start + ROUND_GRACE_MIN + ROUND_CHECK_WINDOW_MIN);
}

function roundHasRun(runs, day, round) {
  return (runs || []).some((run) => {
    const mm = /^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/.exec(run?.generatedAt || '');
    if (!mm || mm[1] !== day) return false;
    const minutes = Number(mm[2]) * 60 + Number(mm[3]);
    return minutes >= round.start && minutes < round.end;
  });
}

/**
 * 순수 함수: 수집한 값 → 문제 목록 [{ key, title, detail, windowed? }]
 * windowed = 확인 창이 지나면 저절로 사라지는 문제(복구 알림을 보내지 않음)
 */
export function evaluate(s, now) {
  const problems = [];
  const add = (key, title, detail = '', extra = {}) => problems.push({ key, title, detail, ...extra });

  if (s.d1Error) add('d1', 'D1 데이터베이스 조회 실패', s.d1Error);

  if (s.feeds) {
    const total = s.feeds.length;
    const failing = s.feeds.filter((f) => f.last_fetch_ok === 0).length;
    const last = s.feeds.reduce((m, f) => Math.max(m, Number(f.last_fetch_at) || 0), 0);
    const ageMin = last ? Math.round((now - last) / 60000) : null;
    if (total && (ageMin == null || ageMin > COLLECT_STALE_MIN)) {
      add('collect', `기사 수집이 ${ageMin == null ? '기록 없음' : `${Math.round(ageMin / 60)}시간째 없음`}`, 'Cron이 돌지 않거나 수집이 모두 실패 중');
    }
    if (total && failing / total >= FEED_FAIL_RATIO) add('feeds', `피드 ${failing}/${total}개 수집 실패`, s.feedErrorSample || '');
  }

  if (s.nas) {
    if (!s.nas.configured) add('nas', 'NAS 릴레이 주소가 없음', 'KV system:decode_proxy_url');
    else if (!s.nas.ok) add('nas', 'NAS 릴레이 응답 없음', s.nas.error || '');
  }

  if (s.decode) {
    if (s.decode.stuck >= DECODE_STUCK_COUNT) {
      const oldest = sqliteUtcToMs(s.decode.oldest);
      const hours = Number.isFinite(oldest) ? Math.round((now - oldest) / 3600000) : null;
      add('decode_stuck', `원문 링크 변환 멈춤 · 대기 ${s.decode.stuck}건`, hours != null ? `가장 오래된 기사 ${hours}시간 전 수집, 시도 0번` : '');
    }
    if (s.decode.gaveUp >= DECODE_GAVEUP_COUNT) add('decode_gaveup', `원문 링크 변환 실패 ${s.decode.gaveUp}건(26시간)`, '구글이 NAS 요청을 막는 중일 수 있음');
  }

  if (s.sheetError) add('sheet', '시트(Apps Script) 읽기 실패', s.sheetError);
  for (const r of s.missingRounds || []) {
    add(`round:${kstDate(now)} ${r.label}`, `${r.label} 꼭 볼 기사 회차가 시트에 없음`, '선정 예약 작업이 안 돌았거나 실패', { windowed: true });
  }

  if (s.app && !s.app.ok) add('app', '앱(Vercel) 응답 실패', s.app.error || '');
  return problems;
}

/**
 * 순수 함수: 이전 상태 + 이번 문제 → 보낼 알림과 새 상태
 * state = { active: { key: { title, since, pushedAt } } }
 */
export function diffState(prev, problems, now, inScope = () => true) {
  const active = { ...(prev?.active || {}) };
  const toAlert = [];
  const recovered = [];
  const seen = new Set();
  for (const p of problems) {
    seen.add(p.key);
    const cur = active[p.key];
    if (!cur) {
      active[p.key] = { title: p.title, since: now, pushedAt: now, windowed: !!p.windowed };
      toAlert.push(p);
    } else if (now - (cur.pushedAt || 0) >= REPUSH_MS) {
      active[p.key] = { ...cur, title: p.title, pushedAt: now };
      toAlert.push({ ...p, repeat: true, since: cur.since });
    }
  }
  for (const [key, cur] of Object.entries(active)) {
    if (seen.has(key) || !inScope(key)) continue;
    // 회차처럼 확인 창이 지나 저절로 빠진 문제는 '복구'가 아니다 — 회차 문제는 그날 하루 기억해 같은 회차로 다시 알리지 않는다
    if (cur.windowed) {
      if (now - cur.since > 24 * 3600 * 1000) delete active[key];
      continue;
    }
    recovered.push({ key, title: cur.title, since: cur.since });
    delete active[key];
  }
  const changed = toAlert.length > 0 || recovered.length > 0 || Object.keys(active).length !== Object.keys(prev?.active || {}).length;
  return { toAlert, recovered, next: { active }, changed };
}

export function formatPush(toAlert, recovered) {
  if (toAlert.length) {
    const lines = toAlert.map((p) => `• ${p.title}${p.repeat ? ' (계속)' : ''}${p.detail ? ` — ${p.detail}` : ''}`);
    if (recovered.length) lines.push(`복구: ${recovered.map((r) => r.title).join(', ')}`);
    return { title: `⚠️ JD Times 점검: 문제 ${toAlert.length}건`, body: lines.join('\n').slice(0, 600), url: '/admin', tag: 'pipeline-watch' };
  }
  return { title: '✅ JD Times 복구', body: recovered.map((r) => `• ${r.title} → 정상`).join('\n').slice(0, 600), url: '/admin', tag: 'pipeline-watch' };
}

async function probeTwice(fn, env) {
  const first = await fn(env);
  if (first.ok || first.configured === false) return first;
  await new Promise((r) => setTimeout(r, 4000));
  return fn(env);
}

/** D1·NAS·앱·시트에서 값을 모은다 (실패는 문제로 기록하고 계속) */
export async function collectSnapshot(env, { now = Date.now(), getDashboard, roundsOnly = false, rounds } = {}) {
  const s = {};
  const userId = Number(env.EXPORT_USER_ID || 1);
  const nowSql = sqlUtc(now);
  if (!roundsOnly) try {
    const [feedsRes, stuckRes, gaveRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT title, last_fetch_at, last_fetch_ok, last_fetch_error FROM feeds WHERE id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)`
      ).bind(userId),
      // backfillOriginalLinks가 고르는 조건과 같게: 그 조건인데도 한 번도 시도되지 않은 기사 = 변환이 멈춘 것
      env.DB.prepare(
        `SELECT COUNT(*) AS stuck, MIN(first_seen_at) AS oldest FROM archived_articles
          WHERE original_link IS NULL AND decode_attempts = 0
            AND first_seen_at >= datetime(?, '-26 hours') AND first_seen_at <= datetime(?, '-${DECODE_STUCK_MIN_AGE_MIN} minutes')
            AND link LIKE 'https://news.google.com/%' AND length(link) < 2048
            AND feed_id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)
            AND (pub_date_epoch IS NULL OR pub_date_epoch = 0
                 OR pub_date_epoch >= (CAST(strftime('%s', first_seen_at) AS INTEGER) * 1000 - ?))`
      ).bind(nowSql, nowSql, userId, STALE_PUB_MS),
      env.DB.prepare(
        `SELECT COUNT(*) AS gave_up FROM archived_articles
          WHERE original_link IS NULL AND decode_attempts >= 3 AND first_seen_at >= datetime(?, '-26 hours')
            AND link LIKE 'https://news.google.com/%'`
      ).bind(nowSql),
    ]);
    s.feeds = feedsRes.results || [];
    const err = s.feeds.find((f) => f.last_fetch_ok === 0 && f.last_fetch_error);
    s.feedErrorSample = err ? `예: ${err.title} — ${String(err.last_fetch_error).slice(0, 80)}` : '';
    const st = stuckRes.results?.[0] || {};
    s.decode = { stuck: Number(st.stuck) || 0, oldest: st.oldest || null, gaveUp: Number(gaveRes.results?.[0]?.gave_up) || 0 };
  } catch (e) {
    s.d1Error = String(e?.message || e).slice(0, 120);
  }

  if (!roundsOnly) {
    const [nas, app] = await Promise.all([probeTwice(probeNas, env), probeTwice(probeVercel, env)]);
    s.nas = nas;
    s.app = app;
  }

  const due = rounds || roundsToCheck(now);
  if (due.length && getDashboard) {
    try {
      const dash = await getDashboard(env);
      const day = kstDate(now);
      s.missingRounds = due.filter((r) => !roundHasRun(dash?.runs, day, r));
    } catch (e) {
      s.sheetError = String(e?.code || e?.message || e).slice(0, 120);
    }
  }
  return s;
}

/**
 * Cron에서 부른다. 새 문제·복구가 있을 때만 푸시하고 KV에 쓴다.
 * roundsOnly: 정각 틱(수집·변환이 외부 요청을 많이 씀)에서는 회차만 본다 — 다른 문제의 상태는 건드리지 않는다.
 */
export async function checkPipeline(env, { now = Date.now(), getDashboard, notify = sendPushToAll, snapshot, roundsOnly = false } = {}) {
  if (!env.RSS_CACHE) return { skipped: 'NOT_CONFIGURED' };
  if (roundsOnly && !roundsToCheck(now).length) return { skipped: 'NO_ROUND_DUE' };
  const s = snapshot || (await collectSnapshot(env, { now, getDashboard, roundsOnly }));
  const problems = evaluate(s, now).filter((p) => !roundsOnly || p.key.startsWith('round:') || p.key === 'sheet');
  const prev = (await env.RSS_CACHE.get(STATE_KEY, 'json').catch(() => null)) || { active: {} };
  const inScope = roundsOnly ? (k) => k.startsWith('round:') || k === 'sheet' : () => true;
  const { toAlert, recovered, next, changed } = diffState(prev, problems, now, inScope);
  let pushed = null;
  if (toAlert.length || recovered.length) {
    pushed = await notify(env, formatPush(toAlert, recovered), { adminOnly: true });
    // 보낼 기기가 있었는데 모두 실패했으면 상태를 저장하지 않아 다음 실행에서 다시 보낸다
    if (pushed?.targets && !pushed.sent) return { problems: problems.map((p) => p.key), pushed, saved: false };
  }
  if (changed) await env.RSS_CACHE.put(STATE_KEY, JSON.stringify(next), { expirationTtl: 7 * 24 * 3600 });
  return { problems: problems.map((p) => p.key), alerted: toAlert.length, recovered: recovered.length, pushed };
}

/** 어드민 확인용: 지금 상태만 계산 (푸시·KV 쓰기 없음) */
export async function previewPipeline(env, { now = Date.now(), getDashboard, forceRounds = false } = {}) {
  const rounds = forceRounds ? ROUNDS.filter((r) => kstMinutes(now) >= r.start + ROUND_GRACE_MIN) : undefined;
  const s = await collectSnapshot(env, { now, getDashboard, rounds });
  const state = (await env.RSS_CACHE?.get(STATE_KEY, 'json').catch(() => null)) || { active: {} };
  return { checkedAt: new Date(now).toISOString(), problems: evaluate(s, now), active: state.active, decode: s.decode || null, nas: s.nas, app: s.app };
}
