/**
 * 앱 "Top 10 전략 인사이트" 화면용 — 구글 시트 "CEO 보고" 탭(하루 3번 07:00·12:00·16:30 Today 대시보드
 * 예약 작업이 그 회차 Top 10의 인사이트를 채움, 분류 열 = '회차 HH:mm')을
 * Apps Script 웹 앱(EXPORT_WEBHOOK_URL, action: 'ceoReport')으로 읽어온다.
 * Apps Script 호출이 1~3초 걸려서 KV에 10분 캐시한다 (?force=true면 새로 읽음).
 */
const CACHE_TTL_SECONDS = 600;
const cacheKey = (days) => `ceo_report:v1:${days}`;

export class CeoReportError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.code = code;
  }
}

/** @returns {Promise<{reports: Array<{date:string, items:Array}>, spreadsheetUrl:string, fetchedAt:string}>} */
export async function getCeoReport(env, { days = 7, force = false, store = true } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) throw new CeoReportError('CEO_REPORT_NOT_CONFIGURED');
  const n = Math.max(1, Math.min(Number(days) || 7, 31));

  if (!force && env.RSS_CACHE) {
    try {
      const cached = await env.RSS_CACHE.get(cacheKey(n), 'json');
      if (cached) return cached;
    } catch {
      // 캐시 실패는 무시하고 새로 읽는다
    }
  }

  const res = await fetch(env.EXPORT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.EXPORT_WEBHOOK_TOKEN, action: 'ceoReport', days: n }),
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
  // 예전 버전 스크립트는 action을 모르고 내보내기(appended)로 처리해 버린다 → 스크립트 갱신 필요
  if (!Array.isArray(data.reports)) throw new CeoReportError('APPS_SCRIPT_OUTDATED');

  const result = { reports: data.reports, spreadsheetUrl: data.spreadsheetUrl || '', fetchedAt: new Date().toISOString() };
  if (store && env.RSS_CACHE) {
    try {
      await env.RSS_CACHE.put(cacheKey(n), JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS });
    } catch {
      // 캐시 저장 실패는 무시
    }
  }
  return result;
}
