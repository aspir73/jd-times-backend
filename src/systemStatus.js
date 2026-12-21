/**
 * 어드민 "시스템 현황" 대시보드용 상태 수집 (GET /api/admin/system-status).
 *
 * 구성: 사용자 → Vercel(앱) → Cloudflare Worker(API·Cron) → D1·KV, Worker → NAS 릴레이 → 구글 뉴스·언론사 RSS,
 *       Worker → Apps Script → 구글 시트.
 * 각 구성의 지금 상태(ok/warn/down/unknown)·지표·에러, 무료 한도 대비 사용량을 한 번에 돌려준다.
 *
 * 무료 한도 사용량은 CF_API_TOKEN(Account Analytics 읽기 권한)과 CF_ACCOUNT_ID 비밀값이 있으면 Cloudflare GraphQL로 실측하고,
 * 없으면 D1에서 알 수 있는 값으로 추정한다 (KV·요청 수는 실측 불가 → 'unmeasured').
 * D1 읽기 한도(하루 500만 행) 보호: 결과를 20초, 기사 집계(건수·변환 대기·시간대별)는 5분 동안 메모리에 둔다.
 * 여기서는 archived_articles를 통째로 세지 않는다 — 2026-12-13에 COUNT(*) 한 번(약 3.7만 행) × 30초 갱신이 하루 읽기의 97%를 썼다.
 */

const DECODE_PROXY_URL_KV_KEY = 'system:decode_proxy_url';
const DEFAULT_APP_URL = 'https://news.lifedeck.dev';
const SCRIPT_NAME = 'jd-times-backend';
const CACHE_MS = 20_000;
const ARCHIVE_CACHE_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 6_000;
const MAX_DECODE_ATTEMPTS = 3;

// 무료 플랜 한도 (2026-12 기준)
export const FREE_LIMITS = {
  d1StorageBytes: 500 * 1024 * 1024, // 데이터베이스 1개당 500MB
  d1RowsWrittenPerDay: 100_000,
  d1RowsReadPerDay: 5_000_000,
  kvWritesPerDay: 1_000,
  kvReadsPerDay: 100_000,
  workerRequestsPerDay: 100_000,
  workerSubrequests: 50,
  cronTriggers: 5,
};

let memo = null;
let archiveMemo = null;

const sqliteUtcToMs = (s) => (s ? Date.parse(`${String(s).replace(' ', 'T')}Z`) : NaN);
const pct = (used, limit) => (limit > 0 && Number.isFinite(used) ? Math.round((used / limit) * 1000) / 10 : null);
const levelRank = { ok: 0, unknown: 0, warn: 1, down: 2 };
const worse = (a, b) => (levelRank[b] > levelRank[a] ? b : a);

async function timed(fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ok: true, ms: Date.now() - t0, value };
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, error: String(err?.message || err).slice(0, 120) };
  }
}

async function fetchTimeout(url, options = {}, ms = PROBE_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 한도 대비 사용률 → 위험도: 70% 이상 주의, 90% 이상 위험 */
export function usageLevel(percent) {
  if (percent == null) return 'unknown';
  if (percent >= 90) return 'down';
  if (percent >= 70) return 'warn';
  return 'ok';
}

/** 피드 마지막 수집 오류 문구 → 어느 구성의 문제인지 */
export function classifyFeedError(message) {
  const m = String(message || '');
  if (/^NAS_/i.test(m)) return 'nas';
  if (/429|403|blocked|captcha/i.test(m)) return 'google';
  return 'worker';
}

export async function probeNas(env) {
  const base = env.RSS_CACHE ? await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY).catch(() => null) : null;
  if (!base) return { configured: false };
  let host = '';
  try {
    const u = new URL(base);
    host = u.hostname.replace(/^[^.]+/, '…'); // 임시 터널 주소 일부만 (전체 주소는 노출하지 않는다)
    u.pathname = u.pathname.replace(/\/decode\/?$/, '') + '/health';
    u.search = '';
    const r = await timed(async () => {
      const res = await fetchTimeout(u.toString(), { headers: env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {} });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return true;
    });
    return { configured: true, host, ...r };
  } catch (err) {
    return { configured: true, host, ok: false, ms: 0, error: String(err?.message || err).slice(0, 120) };
  }
}

export async function probeVercel(env) {
  const url = env.APP_URL || DEFAULT_APP_URL;
  const r = await timed(async () => {
    const res = await fetchTimeout(url, { method: 'GET', redirect: 'follow', headers: { 'User-Agent': 'jd-times-status' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return { status: res.status, server: res.headers.get('server') || '' };
  });
  return { url, ...r };
}

/** Cloudflare GraphQL로 오늘(UTC) 사용량 실측. 비밀값이 없거나 실패하면 { measured: false, reason } */
export async function fetchCloudflareUsage(env, now = Date.now()) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) return { measured: false, reason: 'NOT_CONFIGURED' };
  const day = new Date(now).toISOString().slice(0, 10);
  const query = `query($acc:String!,$d:Date!,$t1:Time!,$t2:Time!,$script:String!){viewer{accounts(filter:{accountTag:$acc}){
    d1:d1AnalyticsAdaptiveGroups(limit:100,filter:{date_geq:$d,date_leq:$d}){sum{rowsRead rowsWritten readQueries writeQueries}}
    kv:kvOperationsAdaptiveGroups(limit:100,filter:{date_geq:$d,date_leq:$d}){sum{requests} dimensions{actionType}}
    wk:workersInvocationsAdaptive(limit:100,filter:{datetime_geq:$t1,datetime_leq:$t2,scriptName:$script}){sum{requests errors subrequests}}
  }}}`;
  try {
    const res = await fetchTimeout(
      'https://api.cloudflare.com/client/v4/graphql',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables: { acc: env.CF_ACCOUNT_ID, d: day, t1: `${day}T00:00:00Z`, t2: new Date(now).toISOString(), script: SCRIPT_NAME } }),
      },
      10_000
    );
    const body = await res.json();
    if (!res.ok || body.errors?.length) return { measured: false, reason: String(body.errors?.[0]?.message || `HTTP ${res.status}`).slice(0, 160) };
    const acc = body.data?.viewer?.accounts?.[0] || {};
    const sum = (rows, key) => (rows || []).reduce((n, r) => n + Number(r.sum?.[key] || 0), 0);
    const kvByAction = {};
    for (const r of acc.kv || []) kvByAction[r.dimensions?.actionType] = (kvByAction[r.dimensions?.actionType] || 0) + Number(r.sum?.requests || 0);
    return {
      measured: true,
      day,
      d1RowsRead: sum(acc.d1, 'rowsRead'),
      d1RowsWritten: sum(acc.d1, 'rowsWritten'),
      kvWrites: (kvByAction.write || 0) + (kvByAction.delete || 0),
      kvReads: kvByAction.read || 0,
      workerRequests: sum(acc.wk, 'requests'),
      workerErrors: sum(acc.wk, 'errors'),
    };
  } catch (err) {
    return { measured: false, reason: String(err?.message || err).slice(0, 160) };
  }
}

function resource(key, label, group, unit, used, limit, { measured, note } = {}) {
  const p = used == null ? null : pct(used, limit);
  return { key, label, group, unit, used: used ?? null, limit, percent: p, level: usageLevel(p), measured: !!measured, note: note || '' };
}

/** 순수 함수: 수집한 값으로 응답을 조립한다 (테스트 가능) */
export function buildSystemStatus({ now, feeds, archive, decode, hourly, dbBytes, probes, usage, latency }) {
  const errors = [];
  const addError = (component, level, title, detail, at, count = 1) => errors.push({ component, level, title, detail: detail || '', at: at ?? null, count });

  // --- 피드 수집 ---
  const failing = feeds.filter((f) => f.last_fetch_ok === 0);
  const lastFetchAt = feeds.reduce((m, f) => Math.max(m, Number(f.last_fetch_at) || 0), 0);
  const collectAgeMin = lastFetchAt ? Math.round((now - lastFetchAt) / 60000) : null;
  const byComp = { nas: [], google: [], worker: [] };
  for (const f of failing) byComp[classifyFeedError(f.last_fetch_error)].push(f);
  for (const comp of Object.keys(byComp)) {
    for (const f of byComp[comp].slice(0, 12)) {
      addError(comp, 'warn', `피드 수집 실패 · ${f.title}`, f.last_fetch_error || '원인 미상', Number(f.last_fetch_at) || null);
    }
    if (byComp[comp].length > 12) addError(comp, 'warn', `…외 ${byComp[comp].length - 12}개 피드 수집 실패`, '', null, byComp[comp].length - 12);
  }

  // --- NAS ---
  const nasP = probes.nas;
  let nasLevel = 'unknown';
  let nasNote = '';
  if (!nasP.configured) {
    nasLevel = 'down';
    nasNote = '릴레이 주소 미설정';
    addError('nas', 'down', 'NAS 릴레이 주소가 없습니다', 'KV system:decode_proxy_url 없음 — 터널 워치독이 주소를 올리지 못함', null);
  } else if (!nasP.ok) {
    nasLevel = 'down';
    nasNote = '응답 없음';
    addError('nas', 'down', 'NAS 릴레이 응답 없음', nasP.error || '', now);
  } else {
    nasLevel = nasP.ms > 3000 ? 'warn' : 'ok';
    nasNote = `${nasP.ms}ms`;
    if (nasLevel === 'warn') addError('nas', 'warn', 'NAS 릴레이 응답 느림', `${nasP.ms}ms`, now);
  }
  const nasFeedFail = byComp.nas.length;
  if (nasFeedFail >= 3 && nasLevel === 'ok') nasLevel = 'warn';

  // --- 구글 뉴스 ---
  const googleFeeds = feeds.filter((f) => /news\.google\.com/.test(f.rss_url || ''));
  const googleFail = googleFeeds.filter((f) => f.last_fetch_ok === 0).length;
  const googleRatio = googleFeeds.length ? googleFail / googleFeeds.length : 0;
  const googleLevel = googleRatio >= 0.4 ? 'down' : googleRatio >= 0.1 ? 'warn' : 'ok';

  // --- 원문 링크 변환 ---
  if (decode.gaveUp > 0) addError('google', 'warn', `원문 링크 변환 포기 ${decode.gaveUp}건 (최근 2일)`, `${MAX_DECODE_ATTEMPTS}번 실패한 기사`, null, decode.gaveUp);
  if (decode.pending >= 100) addError('nas', decode.pending >= 300 ? 'down' : 'warn', `원문 링크 변환 대기 ${decode.pending}건`, 'NAS 릴레이가 느리거나 끊기면 쌓입니다', null, decode.pending);

  // --- Worker / Cron ---
  let workerLevel = 'ok';
  let workerNote = '';
  if (!latency.d1.ok) {
    workerLevel = 'down';
    workerNote = 'D1 응답 실패';
    addError('d1', 'down', 'D1 조회 실패', latency.d1.error, now);
  }
  if (collectAgeMin == null) {
    workerLevel = worse(workerLevel, 'warn');
  } else if (collectAgeMin > 400) {
    workerLevel = worse(workerLevel, 'down');
    addError('worker', 'down', `정기 수집이 ${Math.round(collectAgeMin / 60)}시간째 없음`, 'Cron이 돌지 않거나 모든 수집이 실패 중', lastFetchAt);
  } else if (collectAgeMin > 200) {
    workerLevel = worse(workerLevel, 'warn');
    addError('worker', 'warn', `마지막 수집이 ${collectAgeMin}분 전`, '야간 3시간 간격을 넘었습니다', lastFetchAt);
  }
  if (usage.measured && usage.workerErrors > 0) {
    addError('worker', usage.workerErrors > 20 ? 'warn' : 'ok', `오늘 Worker 오류 ${usage.workerErrors}건`, `요청 ${usage.workerRequests}건 중`, now, usage.workerErrors);
  }

  // --- Vercel ---
  const vp = probes.vercel;
  let vercelLevel = vp.ok ? (vp.ms > 3000 ? 'warn' : 'ok') : 'down';
  if (!vp.ok) addError('vercel', 'down', '앱(Vercel) 응답 실패', `${vp.url} — ${vp.error}`, now);
  else if (vp.ms > 3000) addError('vercel', 'warn', '앱 응답 느림', `${vp.ms}ms`, now);

  // --- 자원 사용량 ---
  const utcStart = Date.parse(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z');
  const estWrites = archive.newToday * 5 + feeds.length * Math.max(1, Math.round((now - utcStart) / 3600000));
  const resources = [
    resource('d1_storage', 'D1 저장 용량', 'D1', 'bytes', dbBytes, FREE_LIMITS.d1StorageBytes, { measured: dbBytes != null, note: '데이터베이스 1개당 500MB' }),
    usage.measured
      ? resource('d1_written', 'D1 쓰기 행 (오늘)', 'D1', '행', usage.d1RowsWritten, FREE_LIMITS.d1RowsWrittenPerDay, { measured: true, note: '하루 10만 행 · 00:00 UTC(09:00 KST)에 초기화' })
      : resource('d1_written', 'D1 쓰기 행 (오늘, 추정)', 'D1', '행', estWrites, FREE_LIMITS.d1RowsWrittenPerDay, { measured: false, note: '신규 기사 × 5(인덱스 포함) + 피드 상태 갱신으로 추정' }),
    usage.measured
      ? resource('d1_read', 'D1 읽기 행 (오늘)', 'D1', '행', usage.d1RowsRead, FREE_LIMITS.d1RowsReadPerDay, { measured: true, note: '하루 500만 행' })
      : resource('d1_read', 'D1 읽기 행 (오늘)', 'D1', '행', null, FREE_LIMITS.d1RowsReadPerDay, { note: '실측 연결 필요' }),
    usage.measured
      ? resource('kv_writes', 'KV 쓰기 (오늘)', 'KV', '회', usage.kvWrites, FREE_LIMITS.kvWritesPerDay, { measured: true, note: '하루 1,000번 · 골프 앱과 계정 공동 사용' })
      : resource('kv_writes', 'KV 쓰기 (오늘)', 'KV', '회', null, FREE_LIMITS.kvWritesPerDay, { note: '가장 빠듯한 한도 — 실측 연결 필요' }),
    usage.measured
      ? resource('kv_reads', 'KV 읽기 (오늘)', 'KV', '회', usage.kvReads, FREE_LIMITS.kvReadsPerDay, { measured: true, note: '하루 10만 번' })
      : resource('kv_reads', 'KV 읽기 (오늘)', 'KV', '회', null, FREE_LIMITS.kvReadsPerDay, { note: '실측 연결 필요' }),
    usage.measured
      ? resource('worker_req', 'Worker 요청 (오늘)', 'Worker', '건', usage.workerRequests, FREE_LIMITS.workerRequestsPerDay, { measured: true, note: '하루 10만 건' })
      : resource('worker_req', 'Worker 요청 (오늘)', 'Worker', '건', null, FREE_LIMITS.workerRequestsPerDay, { note: '실측 연결 필요' }),
    resource('cron', 'Cron 트리거 (이 앱)', 'Worker', '개', 1, FREE_LIMITS.cronTriggers, { measured: true, note: '계정 한도 5개 중 이 앱 1개 (골프 앱 1개 별도)' }),
  ];
  let d1Level = latency.d1.ok ? 'ok' : 'down';
  let kvLevel = latency.kv.ok ? 'ok' : 'down';
  if (!latency.kv.ok) addError('kv', 'down', 'KV 읽기 실패', latency.kv.error, now);
  for (const r of resources) {
    if (r.group === 'D1') d1Level = worse(d1Level, r.level);
    if (r.group === 'KV') kvLevel = worse(kvLevel, r.level);
    if (r.level === 'warn' || r.level === 'down') {
      const comp = r.group === 'D1' ? 'd1' : r.group === 'KV' ? 'kv' : 'worker';
      addError(comp, r.level, `무료 한도 ${r.percent}% 사용 · ${r.label}`, r.note, now);
    }
  }

  const nodes = {
    vercel: { level: vercelLevel, label: 'Vercel', sub: '앱 (Next.js)', metrics: [['응답', vp.ok ? `${vp.ms}ms` : '실패'], ['주소', vp.url.replace(/^https?:\/\//, '')]] },
    worker: {
      level: workerLevel, label: 'Cloudflare Worker', sub: 'API · Cron',
      metrics: [['마지막 수집', collectAgeMin == null ? '—' : `${collectAgeMin}분 전`], ['D1 지연', latency.d1.ok ? `${latency.d1.ms}ms` : '실패'], ...(usage.measured ? [['오늘 요청', usage.workerRequests.toLocaleString('en-US')]] : [])],
      note: workerNote,
    },
    d1: { level: d1Level, label: 'D1', sub: 'SQLite DB', metrics: [['용량', dbBytes == null ? '—' : `${(dbBytes / 1048576).toFixed(1)}MB`], ['기사', archive.total.toLocaleString('en-US')], ['오늘 신규', String(archive.newToday)]] },
    kv: { level: kvLevel, label: 'KV', sub: 'RSS 캐시 · 설정', metrics: [['읽기 지연', latency.kv.ok ? `${latency.kv.ms}ms` : '실패'], ['쓰기', usage.measured ? `${usage.kvWrites}/${FREE_LIMITS.kvWritesPerDay}` : '미실측']] },
    nas: { level: nasLevel, label: 'NAS 릴레이', sub: '터널 · 링크 변환', metrics: [['응답', nasNote || '—'], ['변환 대기', String(decode.pending)], ['NAS 피드 실패', String(nasFeedFail)]] },
    google: { level: googleLevel, label: '구글 뉴스 · 언론사', sub: 'RSS 원천', metrics: [['구글 피드', `${googleFeeds.length - googleFail}/${googleFeeds.length} 정상`], ['전체 실패', String(failing.length)]] },
    sheets: { level: 'unknown', label: 'Apps Script · 시트', sub: '내보내기·대시보드', metrics: [['내보내기', '06:30 외 하루 9번']], note: '시트는 직접 확인' },
    users: { level: 'ok', label: '사용자', sub: '폰 · PC', metrics: [] },
  };

  const overall = Object.values(nodes).reduce((lv, n) => worse(lv, n.level), 'ok');
  const errorCounts = {};
  for (const e of errors) if (e.level !== 'ok') errorCounts[e.component] = (errorCounts[e.component] || 0) + 1;
  errors.sort((a, b) => levelRank[b.level] - levelRank[a.level] || (b.at || 0) - (a.at || 0));

  return {
    generatedAt: now,
    overall,
    nodes,
    resources,
    usage: { measured: !!usage.measured, reason: usage.reason || null, day: usage.day || null },
    hourly,
    errors,
    errorCounts,
    collect: { lastFetchAt: lastFetchAt || null, ageMin: collectAgeMin, feeds: feeds.length, failing: failing.length },
    decode,
  };
}

/** 기사 테이블 집계. 모두 인덱스 범위만 읽고, 전체 건수는 MAX(rowid)로 구한다(기사를 지우지 않아 건수와 같다). */
export async function readArchiveStats(env, now = Date.now()) {
  if (archiveMemo && now - archiveMemo.at < ARCHIVE_CACHE_MS) return archiveMemo.value;
  const nowSql = new Date(now).toISOString().slice(0, 19).replace('T', ' ');
  const [archiveRes, decodeRes, hourlyRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT MAX(rowid) AS total,
              (SELECT COUNT(*) FROM archived_articles WHERE first_seen_at >= ?) AS new_today
         FROM archived_articles`
    ).bind(`${nowSql.slice(0, 10)} 00:00:00`),
    env.DB.prepare(
      `SELECT SUM(CASE WHEN original_link IS NULL AND link LIKE '%news.google.com%' AND decode_attempts < ? THEN 1 ELSE 0 END) AS pending,
              SUM(CASE WHEN original_link IS NULL AND link LIKE '%news.google.com%' AND decode_attempts >= ? THEN 1 ELSE 0 END) AS gave_up
         FROM archived_articles WHERE first_seen_at >= datetime(?, '-2 days')`
    ).bind(MAX_DECODE_ATTEMPTS, MAX_DECODE_ATTEMPTS, nowSql),
    env.DB.prepare(
      `SELECT strftime('%Y-%m-%d %H', first_seen_at) AS h, COUNT(*) AS saved,
              SUM(CASE WHEN link LIKE '%news.google.com%' THEN 1 ELSE 0 END) AS google,
              SUM(CASE WHEN original_link IS NOT NULL THEN 1 ELSE 0 END) AS decoded
         FROM archived_articles WHERE first_seen_at >= datetime(?, '-24 hours') GROUP BY h ORDER BY h`
    ).bind(nowSql),
  ]);
  const value = { archiveRes, decodeRes, hourlyRes };
  archiveMemo = { at: now, value };
  return value;
}

export async function getSystemStatus(env, { now = Date.now(), force = false } = {}) {
  if (!force && memo && now - memo.at < CACHE_MS) return memo.value;

  const [d1Probe, kvProbe] = await Promise.all([
    timed(() => env.DB.prepare('SELECT 1 AS ok').first()),
    timed(() => env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY)),
  ]);
  const [nas, vercel, usage] = await Promise.all([probeNas(env), probeVercel(env), fetchCloudflareUsage(env, now)]);

  const [feedsRes, { archiveRes, decodeRes, hourlyRes }] = await Promise.all([
    env.DB.prepare(
      `SELECT id, title, rss_url, last_fetch_at, last_fetch_ok, last_fetch_error FROM feeds
        WHERE id IN (SELECT feed_id FROM user_feeds)`
    )
      .all()
      .catch(() => ({ results: [] })), // D1이 막혀도 상태·사용량 화면은 보여 준다 (오류는 위 d1Probe가 알림)
    readArchiveStats(env, now).catch(() => ({ archiveRes: {}, decodeRes: {}, hourlyRes: {} })),
  ]);

  // 24시간을 시간 단위로 채워 공백(수집 안 된 시간)이 보이게 한다 (시각은 KST)
  const bucket = new Map((hourlyRes.results || []).map((r) => [r.h, r]));
  const hourly = [];
  const startHour = Math.floor(now / 3600000) * 3600000;
  for (let i = 23; i >= 0; i--) {
    const t = startHour - i * 3600000;
    const key = new Date(t).toISOString().slice(0, 13).replace('T', ' ');
    const r = bucket.get(key);
    hourly.push({ hourKst: new Date(t + 9 * 3600000).getUTCHours(), saved: r?.saved || 0, google: r?.google || 0, decoded: r?.decoded || 0 });
  }

  const a = archiveRes.results?.[0] || {};
  const d = decodeRes.results?.[0] || {};
  const value = buildSystemStatus({
    now,
    feeds: feedsRes.results || [],
    archive: { total: Number(a.total) || 0, newToday: Number(a.new_today) || 0 },
    decode: { pending: Number(d.pending) || 0, gaveUp: Number(d.gave_up) || 0 },
    hourly,
    dbBytes: Number(feedsRes.meta?.size_after) || null,
    probes: { nas, vercel },
    usage,
    latency: { d1: d1Probe, kv: kvProbe },
  });
  memo = { at: now, value };
  return value;
}
