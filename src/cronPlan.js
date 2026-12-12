/**
 * Cron 하나(30분마다)로 모든 정기 작업을 돌린다 (2026-12-07 사용자 요청 — 예전 Cron 4개를 1개로 통합해 계정 Cron 자리를 비움).
 * 실행 시각(KST)을 보고 이번에 할 일을 정한다. wrangler.toml의 crons와 아래 CRON 문자열이 같아야 한다.
 *
 * 예전 Cron과 같은 일정:
 * - 06:30~10:00 KST는 30분마다 수집 (예전 '*\/30 21-23 * * *'·'30 0 * * *'·'0 1 * * *' + 매시 정각)
 * - 그 밖의 정각은 시간대표(src/collectSchedule.js)대로 수집, 수집하지 않는 정각엔 원문 링크 변환만
 * - 10:30·15:30은 원문 링크 변환만 한다 (2026-12-09: 낮 내보내기(11:00·16:00) 직전에 그 사이 수집분을 변환해 두려고. 낮엔 매시 수집만 해서
 *   변환이 없었고, 그 바람에 16:00 묶음의 원문 링크·요약 채움이 1%였다)
 * - 그 밖의 30분엔 아무것도 하지 않음
 * - 06:30 시트 내보내기, 11:00·16:00 낮 시트 내보내기, 00:00 보안·LG전자 표시 리셋
 * - RSS 원본 KV 캐시(장애 때 마지막 수단)는 0·6·12·18시 정각 수집 때만 갱신 (2026-12-08 KV 하루 쓰기 1,000번 한도 —
 *   예전엔 수집마다 구글 뉴스 피드 수(약 25개)만큼 썼다)
 * 바뀐 점: 07:00·08:00·10:00은 예전엔 링크 변환과 수집이 Cron 두 개로 따로 돌았지만, 이제 한 번의 실행(외부 요청 50개 한도)이라
 * 수집만 한다(수집 안에도 링크 변환 몫이 있음). 변환 전용 실행 한 번이 최대 675건을 처리해 하루 수집량(150건 안팎)에 충분하다.
 */
import { isHourlyCollectRun } from './collectSchedule.js';
import { INTRADAY_EXPORT_HOURS_KST } from './dailyExport.js';

export const CRON = '*/30 * * * *';

const KST_OFFSET_MS = 9 * 3600 * 1000;
const MORNING_START = 6 * 60 + 30; // 06:30 KST
const MORNING_END = 10 * 60; // 10:00 KST
const PRE_EXPORT_DECODE_MINUTES = [10 * 60 + 30, 15 * 60 + 30]; // 10:30·15:30 KST — 낮 내보내기 30분 전 변환 전용 실행

/**
 * @param {number} scheduledTime epoch ms (event.scheduledTime)
 * @returns {{work: 'collect'|'decode'|'none', dailyExport: boolean, intradayExport: boolean, markerReset: boolean, embeddingCleanup: boolean, rssCacheWrite: boolean}}
 */
export function planCronRun(scheduledTime) {
  const kst = new Date(scheduledTime + KST_OFFSET_MS);
  const h = kst.getUTCHours();
  const m = kst.getUTCMinutes();
  const minuteOfDay = h * 60 + m;
  const onTheHour = m < 15; // 정각 회차 (실행이 몇 초 늦어도 scheduledTime은 정각이지만 여유를 둔다)
  const morning = minuteOfDay >= MORNING_START && minuteOfDay <= MORNING_END;

  let work;
  if (morning) work = 'collect';
  else if (!onTheHour) work = minuteOfDay >= PRE_EXPORT_DECODE_MINUTES[0] && minuteOfDay < PRE_EXPORT_DECODE_MINUTES[0] + 15 || minuteOfDay >= PRE_EXPORT_DECODE_MINUTES[1] && minuteOfDay < PRE_EXPORT_DECODE_MINUTES[1] + 15 ? 'decode' : 'none';
  else work = isHourlyCollectRun(scheduledTime) ? 'collect' : 'decode';

  return {
    work,
    dailyExport: h === 6 && !onTheHour,
    intradayExport: onTheHour && INTRADAY_EXPORT_HOURS_KST.has(h),
    markerReset: onTheHour && h === 0,
    embeddingCleanup: onTheHour && h === 0, // 00:00 KST — 3일 넘은 기사의 임베딩 캐시 비우기 (D1 용량)
    rssCacheWrite: work === 'collect' && onTheHour && h % 6 === 0,
  };
}
