/**
 * 피드 성적 판정 (순수 함수 — 테스트용).
 * used = Top10 선정 + 직접 스크랩, rate = used / 수집(%).
 */
export function judgeFeed({ category, age_days: age, collected, used, rate }, days = 7) {
  if (String(category || '').includes('커뮤니티')) return 'community';
  if (age < 7) return 'trial';
  const weekly = (collected * 7) / days;
  if (used === 0) return 'drop';
  // 비율이 낮아도 주 5건 이상 쓰이면 핵심 피드(예: '보안')라 손볼 곳으로 보지 않는다
  if (weekly >= 100 && rate < 2 && (used * 7) / days < 5) return 'tune';
  if (used >= 3 && rate >= 8) return 'good';
  return 'keep';
}
