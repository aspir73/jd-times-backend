/**
 * 매시 정각 Cron('0 * * * *')이 이번 시각에 전체 수집을 할지 정하는 시간대표 (KST 기준).
 * 수집하지 않는 시각에는 원문 링크 변환만 한다(src/index.js scheduled 참고).
 *
 * 2026-12-03 D1 실측(최근 14일 발행 시각 분포)으로 정했다:
 * - 평일 발행은 09~11시, 14~17시에 몰리고(시간당 200~330건) 19~05시는 시간당 20~80건.
 * - 주말 발행량은 평일의 약 1/4.
 * - 구글 뉴스 RSS는 기사를 보통 수 시간 늦게 보여 주므로(발행 후 3시간 안 수집 29%) 1시간보다 촘촘한 수집은 효과가 적다.
 *
 * 그래서 평일 낮(11~18시)은 매시, 그 밖은 3시간마다(0·3·6·9·21시). 06:30~10:00은 별도 Cron이 30분마다 수집하고,
 * 10:00은 '0 1 * * *' Cron이 수집하므로 여기서는 10시를 넣지 않는다(같은 순간 중복 수집 방지).
 */
const WEEKDAY_COLLECT_HOURS_KST = new Set([0, 3, 6, 9, 11, 12, 13, 14, 15, 16, 17, 18, 21]);
const WEEKEND_COLLECT_HOURS_KST = new Set([0, 3, 6, 9, 12, 15, 18, 21]);

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** @param {number} scheduledTime epoch ms (event.scheduledTime) */
export function isHourlyCollectRun(scheduledTime) {
  const kst = new Date(scheduledTime + KST_OFFSET_MS);
  const day = kst.getUTCDay(); // 0 일요일, 6 토요일
  const hours = day === 0 || day === 6 ? WEEKEND_COLLECT_HOURS_KST : WEEKDAY_COLLECT_HOURS_KST;
  return hours.has(kst.getUTCHours());
}
