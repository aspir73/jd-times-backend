/**
 * 스크랩 시각(KST) → "다이제스트 날짜(YYYY-MM-DD)" 계산.
 * 규칙: 그날 00:00~23:59(KST) 스크랩 = 그날 다이제스트 (2026-12-07 사용자 요청으로 마감을 오전 10시 → 23:59로 변경).
 * 월~일 같은 규칙 (2026-12-07부터 주말도 그날 칸).
 * 프론트엔드 lib/digestDate.js와 wrangler.toml의 마감 Cron(01:00 UTC)도 같은 시각으로 맞춰야 한다.
 */
// 마감 시각(시). 24 = 그날 23:59까지 그날 다이제스트. 예전 값 10(오전 10시 마감).
export const DIGEST_CUTOFF_HOUR = 24;

export function computeDigestDate(scrapedAtIso) {
  const d = new Date(scrapedAtIso);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type).value;

  const y = Number(get('year'));
  const m = Number(get('month'));
  const day = Number(get('day'));
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;

  const candidate = new Date(Date.UTC(y, m - 1, day));
  if (hour >= DIGEST_CUTOFF_HOUR) candidate.setUTCDate(candidate.getUTCDate() + 1);

  // 주말도 평일과 같은 규칙 — 토·일 스크랩은 그날 칸 (2026-12-07 사용자 요청, 예전엔 다음 월요일로 이월)

  const yy = candidate.getUTCFullYear();
  const mm = String(candidate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(candidate.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}
