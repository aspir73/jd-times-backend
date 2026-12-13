/**
 * 무료 한도 사용량 알림 (2026-12-13 D1 읽기 한도 초과로 앱이 멈춘 뒤 추가).
 * 30분 Cron마다 Cloudflare 실측값(GraphQL, 외부 요청 1개)을 보고, D1 읽기·D1 쓰기·KV 쓰기가 50%·70%를 처음 넘으면
 * 어드민 기기에 웹 푸시를 보낸다. D1을 쓰지 않으므로 D1이 막혀도 동작한다. 같은 날(UTC) 같은 단계는 한 번만.
 */
import { fetchCloudflareUsage, FREE_LIMITS } from './systemStatus.js';
import { sendPushToAll } from './webPush.js';

export const ALERT_LEVELS = [50, 70];
const KEY_PREFIX = 'usage_alert:';
const METRICS = [
  ['d1RowsRead', 'D1 읽기', FREE_LIMITS.d1RowsReadPerDay],
  ['d1RowsWritten', 'D1 쓰기', FREE_LIMITS.d1RowsWrittenPerDay],
  ['kvWrites', 'KV 쓰기', FREE_LIMITS.kvWritesPerDay],
];

/** 순수 함수: 이미 보낸 단계(sent: {항목: 단계})보다 높은 단계를 넘은 항목 */
export function findAlerts(usage, sent = {}) {
  return METRICS.flatMap(([key, label, limit]) => {
    const percent = Math.floor(((usage[key] || 0) / limit) * 100);
    const level = [...ALERT_LEVELS].reverse().find((l) => percent >= l);
    return level && level > (sent[key] || 0) ? [{ key, label, level, percent }] : [];
  });
}

export async function checkUsageAlert(env, { now = Date.now(), fetchUsage = fetchCloudflareUsage, notify = sendPushToAll } = {}) {
  if (!env.RSS_CACHE) return { skipped: 'NOT_CONFIGURED' };
  const usage = await fetchUsage(env, now);
  if (!usage.measured) return { skipped: usage.reason || 'NOT_MEASURED' };
  if (!findAlerts(usage).length) return { alerts: 0 };

  const key = KEY_PREFIX + usage.day;
  const sent = (await env.RSS_CACHE.get(key, 'json')) || {};
  const alerts = findAlerts(usage, sent);
  if (!alerts.length) return { alerts: 0 };

  const pushed = await notify(env, {
    title: `⚠️ JD Times 무료 한도 ${Math.max(...alerts.map((a) => a.level))}% 넘음`,
    body: `${alerts.map((a) => `${a.label} ${a.percent}%`).join(' · ')} — 한도는 매일 09:00에 초기화`,
    url: '/admin',
    tag: `usage-${usage.day}`,
  });
  // 보낼 곳이 있었는데 모두 실패했으면 다음 실행에서 다시 시도한다
  if (pushed?.targets && !pushed.sent) return { alerts: alerts.length, pushed };
  for (const a of alerts) sent[a.key] = a.level;
  await env.RSS_CACHE.put(key, JSON.stringify(sent), { expirationTtl: 3 * 24 * 60 * 60 });
  return { alerts: alerts.length, pushed };
}
