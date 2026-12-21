/**
 * Cron 하나(30분마다)로 모든 정기 작업을 돌린다 (2026-12-07 사용자 요청 — 예전 Cron 4개를 1개로 통합해 계정 Cron 자리를 비움).
 * 실행 시각(KST)을 보고 이번에 할 일을 정한다. wrangler.toml의 crons와 아래 CRON 문자열이 같아야 한다.
 *
 * 예전 Cron과 같은 일정:
 * - 06:30~10:00 KST는 30분마다 수집 (예전 '*\/30 21-23 * * *'·'30 0 * * *'·'0 1 * * *' + 매시 정각)
 * - 그 밖의 정각은 시간대표(src/collectSchedule.js)대로 수집, 수집하지 않는 정각엔 원문 링크 변환만
 * - 낮 내보내기 사이(10:30·12:30·14:30·15:30·20:30)는 원문 링크 변환만 한다. 낮엔 매시 수집만 해서 변환이 없으면
 *   구글 뉴스 링크 그대로 시트에 들어간다(2026-12-09 16:00 묶음의 원문 링크 채움 1%)
 * - 그 밖의 30분엔 아무것도 하지 않음
 * - 06:30 시트 내보내기, 05·09·10·11·12·13·15·16·21시 낮 시트 내보내기(2026-12-13 늘림), 00:00 보안·LG전자 표시 리셋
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
// 낮 내보내기 30분 전 변환 전용 실행 (KST). 05:00은 그 실행 자체가 변환 뒤 내보내기라 따로 두지 않는다.
// 수집 실행이 곧바로 변환까지 하므로(runScheduledArchive) 여기 회차들은 남은 것을 처리하는 예비다.
// 사내 메신저 자동 전송 확인 시각 (KST 분): 회차 예약 작업(07:00·12:30·16:30)이 시트를 채운 뒤 30분 간격 3번까지 본다 (2026-12-21)
const MESSENGER_MINUTES = new Set([7 * 60 + 30, 8 * 60, 8 * 60 + 30, 13 * 60, 13 * 60 + 30, 14 * 60, 17 * 60, 17 * 60 + 30, 18 * 60]);
const PRE_EXPORT_DECODE_MINUTES = new Set([10, 12, 14, 15, 20].map((hour) => hour * 60 + 30));

/**
 * @param {number} scheduledTime epoch ms (event.scheduledTime)
 * @returns {{work: 'collect'|'decode'|'none', dailyExport: boolean, intradayExport: boolean, markerReset: boolean, embeddingCleanup: boolean, messengerSend: boolean, rssCacheWrite: boolean, pipelineWatch: 'full'|'rounds'}}
 */
export function planCronRun(scheduledTime) {
  const kst = new Date(scheduledTime + KST_OFFSET_MS);
  const h = kst.getUTCHours();
  const m = kst.getUTCMinutes();
  const minuteOfDay = h * 60 + m;
  const onTheHour = m < 15; // 정각 회차 (실행이 몇 초 늦어도 scheduledTime은 정각이지만 여유를 둔다)
  const morning = minuteOfDay >= MORNING_START && minuteOfDay <= MORNING_END;

  let work;
  if (!onTheHour && PRE_EXPORT_DECODE_MINUTES.has(minuteOfDay - (m % 30))) work = 'decode';
  else if (morning) work = 'collect';
  else if (!onTheHour) work = 'none';
  else work = isHourlyCollectRun(scheduledTime) ? 'collect' : 'decode';

  return {
    work,
    dailyExport: h === 6 && !onTheHour,
    intradayExport: onTheHour && INTRADAY_EXPORT_HOURS_KST.has(h),
    messengerSend: MESSENGER_MINUTES.has(minuteOfDay - (m % 30)),
    markerReset: onTheHour && h === 0,
    embeddingCleanup: onTheHour && h === 0, // 00:00 KST — 3일 넘은 기사의 임베딩 캐시 비우기 (D1 용량)
    rssCacheWrite: work === 'collect' && onTheHour && h % 6 === 0,
    // 흐름 고장 점검 (src/pipelineWatch.js): 매시 30분은 전체, 정각은 회차(시트)만 — 정각은 수집·변환이 외부 요청을 많이 쓴다
    pipelineWatch: onTheHour ? 'rounds' : 'full',
  };
}
