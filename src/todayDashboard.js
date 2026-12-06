/**
 * 앱 Today News 대시보드용 — 구글 시트 "Today 대시보드" 탭을 Apps Script 웹 앱(action: 'todayDashboard')으로 읽는다.
 * 탭은 하루 3번(07:30·12:00·16:30 KST) Claude 예약 작업이 채운다: 뉴스 요약(5줄 이내) · 오늘의 뉴스(Top10) ·
 * 주요 뉴스(분류별 5건 이내). 앱은 가장 최근 회차를 기본으로 보여 주고, 회차 탭으로 같은 날 다른 회차를 고른다.
 * Apps Script 호출이 1~3초 걸려서 KV에 5분 캐시한다 (?force=true면 새로 읽음).
 */
import { CeoReportError } from './ceoReport.js';

const CACHE_TTL_SECONDS = 300;
const CACHE_KEY = 'today_dashboard:v2';
// 앱 회차 탭(07:30·12:00·16:30)용으로 최근 회차를 몇 개 함께 받는다 (오늘 3회 + 어제 몇 회)
const RECENT_RUNS = 6;

/** @returns {Promise<{run: object|null, runs: object[], spreadsheetUrl: string, fetchedAt: string}>} run = 가장 최근 회차, runs = 최근 회차들(최신순) */
export async function getTodayDashboard(env, { force = false } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) throw new CeoReportError('CEO_REPORT_NOT_CONFIGURED');

  if (!force && env.RSS_CACHE) {
    try {
      const cached = await env.RSS_CACHE.get(CACHE_KEY, 'json');
      if (cached) return cached;
    } catch {
      // 캐시 실패는 무시하고 새로 읽는다
    }
  }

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

  const result = { run: data.runs[0] || null, runs: data.runs, spreadsheetUrl: data.spreadsheetUrl || '', fetchedAt: new Date().toISOString() };
  if (env.RSS_CACHE) {
    try {
      await env.RSS_CACHE.put(CACHE_KEY, JSON.stringify(result), { expirationTtl: CACHE_TTL_SECONDS });
    } catch {
      // 캐시 저장 실패는 무시
    }
  }
  return result;
}
