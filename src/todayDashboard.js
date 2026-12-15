/**
 * 앱 Today News 대시보드용 — 구글 시트 "Today 대시보드" 탭을 Apps Script 웹 앱(action: 'todayDashboard')으로 읽는다.
 * 탭은 하루 3번(07:00·12:00·16:30 KST) Claude 예약 작업이 채운다: 뉴스 요약(5줄 이내) · 오늘의 뉴스(Top10) ·
 * 주요 뉴스(분류별 5건 이내). 앱은 가장 최근 회차를 기본으로 보여 주고, 회차 탭으로 같은 날 다른 회차를 고른다.
 * Apps Script 호출이 1~3초 걸려서 KV에 5분 캐시한다 (?force=true면 새로 읽음).
 */
import { CeoReportError, getCeoReport } from './ceoReport.js';
import { attachShortIds } from './shortLink.js';

// 시트를 읽은 결과는 KV에 오래 두고(2일), 5분이 지난 저장본은 일단 그대로 돌려준 뒤 뒤에서 새로 읽는다(stale-while-revalidate).
// 대시보드는 하루 3번만 바뀌는데 Apps Script 호출이 1~3초(쉬었다 부르면 더) 걸려 앱 진입이 느렸다 (2026-12-07 사용자 요청).
// 저장본을 새로 읽는 간격: 회차가 만들어지는 시간대(07:00·12:30·16:30부터 1시간)엔 5분, 그 밖엔 1시간.
// 다시 읽을 때마다 KV에 쓰므로(하루 1,000번 한도, 2026-12-08) 바뀔 일이 없는 시간엔 덜 읽는다. 새로고침 버튼(force)은 언제나 새로 읽음.
const FRESH_MS = 5 * 60 * 1000;
const QUIET_FRESH_MS = 60 * 60 * 1000;
const RUN_WINDOWS_KST = [7 * 60, 12 * 60 + 30, 16 * 60 + 30]; // 분

export function freshMsAt(now) {
  const kst = new Date(now + 9 * 3600 * 1000);
  const minute = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  return RUN_WINDOWS_KST.some((start) => minute >= start && minute < start + 60) ? FRESH_MS : QUIET_FRESH_MS;
}
const STORE_TTL_SECONDS = 2 * 24 * 60 * 60;
const CACHE_KEY = 'today_dashboard:v6'; // v6: 중국 외신 제목 말머리 '[외신_중국]' 통일 (2026-12-09). v4: Top 10 항목에 인사이트(insight) 포함 (2026-12-08). v5: 짧은 링크 shortId 포함 — 예전 저장본엔 없어서 버림 (2026-12-09)
// 앱 회차 탭(07:00·12:00·16:30)용으로 최근 회차를 몇 개 함께 받는다 (오늘 3회 + 어제 몇 회)
const RECENT_RUNS = 6;

/**
 * Top 10 항목마다 "CEO 보고" 탭의 인사이트(핵심 내용·전략적 시사점)를 붙인다 — 같은 예약 작업이 같은 Top 10으로 쓰므로
 * 기사ID(+보고일)로 맞춘다 (2026-12-08 사용자 요청: Today News와 Top 10 전략 인사이트 화면 통합).
 */
export function attachInsights(runs, reports) {
  const byDateId = new Map();
  const byId = new Map();
  for (const rep of reports || []) {
    for (const it of rep.items || []) {
      if (!it.articleId) continue;
      const insight = {
        core: String(it.summary || '').trim(),
        implication: String(it.reason || '').replace(/^전략적 시사점\s*[:：]\s*/, '').trim(),
        verified: Boolean(it.verified),
      };
      if (!insight.core && !insight.implication) continue;
      byDateId.set(`${rep.date}|${it.articleId}`, insight);
      if (!byId.has(it.articleId)) byId.set(it.articleId, insight);
    }
  }
  return (runs || []).map((run) => {
    const date = String(run.generatedAt || '').slice(0, 10);
    return {
      ...run,
      top: (run.top || []).map((item) => {
        const insight = item.articleId && (byDateId.get(`${date}|${item.articleId}`) || byId.get(item.articleId));
        return insight ? { ...item, insight } : item;
      }),
    };
  });
}

// 중국 본토 매체 (영문 기사여도 '[외신_중국]'). 도메인 끝이 일치하면 중국 매체로 본다.
const CHINA_OUTLET_HOSTS = [
  'globaltimes.cn', 'xinhuanet.com', 'cgtn.com', 'chinadaily.com.cn', 'people.com.cn', 'ithome.com', '36kr.com',
  'huxiu.com', 'caixin.com', 'sina.com.cn', 'sohu.com', 'qq.com', '163.com', 'cnbeta.com.tw', 'jiemian.com',
];

function isChinaOutletLink(link) {
  try {
    const host = new URL(link).hostname.toLowerCase();
    return host.endsWith('.cn') || CHINA_OUTLET_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

/**
 * 중국 외신 기사 제목 말머리를 '[외신_중국]'으로 통일한다 (2026-12-09 사용자 요청: 꼭 볼 기사의 중국 외신 표시).
 * - 예약 작업·수집이 붙인 옛 '[중국] ' → '[외신_중국] '
 * - 중국 본토 매체 기사에 붙은 '[외신] ' → '[외신_중국] '
 * 시트의 제목은 그대로 두고 앱으로 나가는 응답에서만 바꾼다(스크랩·복사 문구도 이 제목을 씀).
 */
export function tagChinaForeign(item) {
  const title = String(item?.title || '');
  if (title.startsWith('[중국]')) return { ...item, title: title.replace(/^\[중국\]\s*/, '[외신_중국] ') };
  if (title.startsWith('[외신]') && isChinaOutletLink(item.link)) return { ...item, title: title.replace(/^\[외신\]\s*/, '[외신_중국] ') };
  return item;
}

function tagChinaInRuns(runs) {
  return (runs || []).map((run) => ({
    ...run,
    top: (run.top || []).map(tagChinaForeign),
    sections: (run.sections || []).map(tagChinaForeign),
  }));
}

async function fetchFromSheet(env) {
  // 인사이트도 같이 읽는다(실패해도 대시보드는 보여 줌)
  const ceoPromise = getCeoReport(env, { days: 3, force: true, store: false }).catch((err) => {
    console.log('[today-dashboard] 인사이트 읽기 실패:', String(err?.message || err));
    return null;
  });
  const res = await fetch(env.EXPORT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.EXPORT_WEBHOOK_TOKEN, action: 'todayDashboard', runs: RECENT_RUNS }),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new CeoReportError('CEO_REPORT_FAILED', `Apps Script 응답이 JSON이 아님 (${res.status})`);
  }
  if (!res.ok || data?.ok === false) {
    throw new CeoReportError('CEO_REPORT_FAILED', String(data?.error || res.status));
  }
  // 예전 버전 스크립트는 이 action을 몰라서 내보내기(appended)로 처리한다 → 사용자가 Apps Script를 새 버전으로 배포해야 함
  if (!Array.isArray(data.runs)) throw new CeoReportError('APPS_SCRIPT_OUTDATED');

  const ceo = await ceoPromise;
  const runs = await attachShortIds(env, attachInsights(tagChinaInRuns(data.runs), ceo?.reports));
  const result = { run: runs[0] || null, runs, spreadsheetUrl: data.spreadsheetUrl || '', fetchedAt: new Date().toISOString() };
  if (env.RSS_CACHE) {
    try {
      await env.RSS_CACHE.put(CACHE_KEY, JSON.stringify({ ...result, storedAt: Date.now() }), { expirationTtl: STORE_TTL_SECONDS });
    } catch {
      // 캐시 저장 실패는 무시
    }
  }
  return result;
}

/**
 * @param {{force?: boolean, ctx?: ExecutionContext, now?: number}} opts - ctx가 있으면 오래된 저장본을 바로 주고 뒤에서 새로 읽는다
 * @returns {Promise<{run: object|null, runs: object[], spreadsheetUrl: string, fetchedAt: string, stale: boolean}>}
 *   run = 가장 최근 회차, runs = 최근 회차들(최신순), stale = 저장본을 줬고 지금 뒤에서 새로 읽는 중(앱이 잠시 뒤 다시 확인)
 */
export async function getTodayDashboard(env, { force = false, ctx, now = Date.now() } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) throw new CeoReportError('CEO_REPORT_NOT_CONFIGURED');

  let cached = null;
  if (!force && env.RSS_CACHE) {
    try {
      cached = await env.RSS_CACHE.get(CACHE_KEY, 'json');
    } catch {
      // 캐시 실패는 무시하고 새로 읽는다
    }
  }
  if (cached) {
    const { storedAt, ...result } = cached;
    if (now - (storedAt || 0) < freshMsAt(now)) return { ...result, stale: false };
    if (ctx?.waitUntil) {
      ctx.waitUntil(fetchFromSheet(env).catch((err) => console.log('[today-dashboard] 뒤에서 새로 읽기 실패:', String(err?.message || err))));
      return { ...result, stale: true };
    }
  }
  return { ...(await fetchFromSheet(env)), stale: false };
}

/** 회원에게 보여 줄 대시보드: Top 10 항목의 전략 인사이트(어드민 전용)를 뺀다 */
export function stripInsights(data) {
  const strip = (it) => {
    if (!it || typeof it !== 'object' || !('insight' in it)) return it;
    const { insight, ...rest } = it; // eslint-disable-line no-unused-vars
    return rest;
  };
  const cut = (run) => (run && Array.isArray(run.top) ? { ...run, top: run.top.map(strip) } : run);
  return { ...data, run: cut(data.run), runs: Array.isArray(data.runs) ? data.runs.map(cut) : data.runs };
}
