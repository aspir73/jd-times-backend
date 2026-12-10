/**
 * 피드 주간 성적표 — `npm run feed:score` (기본 최근 7일, `npm run feed:score -- 14`)
 *
 * 피드마다 "얼마나 모았나 → 얼마나 쓰였나"를 본다 (2026-12-10 사용자 요청).
 *  - 수집: archived_articles
 *  - Top10: 대시보드 Top 10이 자동 스크랩된 이력(KV today_autopick:v2:<사용자>) — 앱에서 대시보드를 연 날만 남는다
 *  - 직접: 사용자가 손으로 스크랩한 기사 (picked_articles 중 자동 스크랩이 아닌 것)
 *  - 클릭: 공유한 짧은 링크를 사람이 연 기사 수
 * 읽기만 한다. 구독 해제 같은 변경은 하지 않는다.
 */
import { execSync } from 'node:child_process';
import { judgeFeed } from './feed-score-rules.mjs';

const DAYS = Math.min(Math.max(Number(process.argv[2]) || 7, 1), 35);
const USER_ID = 1;

const sh = (cmd) => execSync(cmd, { encoding: 'utf8', maxBuffer: 1024 * 1024 * 32, stdio: ['ignore', 'pipe', 'pipe'] });
const query = (sql) => {
  const raw = sh(`npx wrangler d1 execute jd-times-db --remote --json --command "${sql.replace(/\s+/g, ' ').trim()}"`);
  return JSON.parse(raw.slice(raw.indexOf('[')))[0].results;
};

const since = `datetime('now','-${DAYS} days')`;
const feeds = query(`
  SELECT u.feed_id AS id, u.title, u.category,
    CASE WHEN f.rss_url LIKE '%news.google.com%' THEN 1 ELSE 0 END AS google,
    CAST(julianday('now') - julianday(u.created_at) AS INTEGER) AS age_days,
    (SELECT COUNT(*) FROM archived_articles a WHERE a.feed_id = u.feed_id AND a.first_seen_at >= ${since}) AS collected
  FROM user_feeds u JOIN feeds f ON f.id = u.feed_id
  WHERE u.user_id = ${USER_ID}
`);

const stateRaw = sh(`npx wrangler kv key get --binding=RSS_CACHE --remote today_autopick:v2:${USER_ID}`);
const history = JSON.parse(stateRaw.slice(stateRaw.indexOf('{'))).history || {};
const cutoff = new Date(Date.now() + 9 * 3600e3 - DAYS * 86400e3).toISOString().slice(0, 10);
const autoDays = Object.keys(history).filter((d) => d > cutoff).sort();
const autoAll = new Set(Object.values(history).flat());
const topIds = [...new Set(autoDays.flatMap((d) => history[d]))].filter((id) => /^[0-9a-f]+$/.test(id));

const top = {};
for (let i = 0; i < topIds.length; i += 50) {
  const list = topIds.slice(i, i + 50).map((id) => `'${id}'`).join(',');
  for (const r of query(`SELECT feed_id, COUNT(*) AS n FROM archived_articles WHERE article_id IN (${list}) GROUP BY feed_id`)) {
    top[r.feed_id] = (top[r.feed_id] || 0) + r.n;
  }
}
const manual = {};
for (const r of query(`
  SELECT a.feed_id, p.article_id FROM picked_articles p JOIN archived_articles a ON a.article_id = p.article_id
   WHERE p.user_id = ${USER_ID} AND p.picked_at >= ${since}
`)) {
  if (!autoAll.has(r.article_id)) manual[r.feed_id] = (manual[r.feed_id] || 0) + 1;
}
const clicks = Object.fromEntries(
  query(`
    SELECT a.feed_id, COUNT(DISTINCT c.article_id) AS n FROM short_link_clicks c JOIN archived_articles a ON a.article_id = c.article_id
     WHERE c.is_bot = 0 AND c.clicked_at >= ${since} GROUP BY a.feed_id
  `).map((r) => [r.feed_id, r.n])
);

const rows = feeds.map((f) => {
  const r = { ...f, top: top[f.id] || 0, manual: manual[f.id] || 0, clicked: clicks[f.id] || 0 };
  r.used = r.top + r.manual;
  r.rate = r.collected ? (100 * r.used) / r.collected : 0;
  r.verdict = judgeFeed(r, DAYS);
  return r;
});

const line = (r) =>
  `  [${r.id}] ${r.title}${r.google ? ' (구글)' : ''} — 수집 ${r.collected} · Top10 ${r.top} · 직접 ${r.manual} · 클릭 ${r.clicked} · 활용 ${r.rate.toFixed(1)}%`;

console.log(`피드 성적표 — 최근 ${DAYS}일 (구독 ${rows.length}개, 그중 구글 뉴스 ${rows.filter((r) => r.google).length}개)`);
console.log(`Top10 이력이 있는 날: ${autoDays.length ? `${autoDays[0]} ~ ${autoDays.at(-1)} (${autoDays.length}일)` : '없음'}`);
if (autoDays.length < DAYS) console.log('※ 이력이 기간보다 짧아 "선정 없음" 판단은 참고만 하세요.');
for (const [key, label] of [
  ['drop', '정리 후보 (모으는데 한 번도 안 쓰임)'],
  ['tune', '검색어 손볼 곳 (양은 많은데 거의 안 쓰임)'],
  ['good', '알짜'],
  ['keep', '유지'],
  ['community', '커뮤니티 (단서용이라 선정 대상 아님)'],
  ['trial', '시험 중 (추가한 지 7일 안 됨)'],
]) {
  const group = rows.filter((r) => r.verdict === key).sort((a, b) => (key === 'good' ? b.rate - a.rate : b.collected - a.collected));
  if (!group.length) continue;
  console.log(`\n■ ${label} — ${group.length}개`);
  group.forEach((r) => console.log(line(r)));
}
