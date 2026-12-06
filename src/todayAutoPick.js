/**
 * Today 대시보드의 "꼭 볼 기사 Top 10"을 어드민의 내 스크랩(Today News 스크랩)에 자동으로 넣는다 (2026-12-06 사용자 요청).
 *
 * 흐름: Claude 예약 작업이 하루 3번(07:30·12:00·16:30 KST) 시트 "Today 대시보드" 탭에 새 회차를 쓴다 →
 * 어드민이 앱에서 대시보드를 불러올 때(GET /api/admin/today-dashboard) 가장 최근 회차가 지난번에 넣은 회차보다
 * 새로우면 syncTodayTopPicks()가 스크랩을 바꾼다. 새 Cron을 만들지 않으려고 조회 시점에 맞춘다
 * (스크랩은 앱에서만 보이므로 앱을 열 때 맞추면 충분하다).
 *
 * 바꾸는 방법: 직전 회차에 "자동으로" 넣은 스크랩을 지우고(리셋) 새 Top 10을 넣는다.
 * - 사용자가 직접 스크랩한 기사는 자동으로 넣은 것으로 기록하지 않으므로 지우지 않는다.
 * - 북마크가 켜진 기사(사용자가 북마크했거나 CEO 보고 자동 스크랩)는 리셋하지 않는다.
 * - 지난번에 넣은 회차와 기사ID는 KV에 사용자별로 기록한다 (DB 스키마 변경 없음).
 */
import { computeDigestDate } from './utils/digestDate.js';
import { hashArticleId } from './utils/hash.js';

const stateKey = (userId) => `today_autopick:v1:${userId}`;
const KEEP_SECONDS = 14 * 24 * 3600;

/**
 * @param {object} run - getTodayDashboard()의 run (가장 최근 회차) — { generatedAt, top: [{ title, link, source, category, articleId, order }] }
 * @returns {Promise<{skipped?: string, generatedAt?: string, added?: number, removed?: number}>}
 */
export async function syncTodayTopPicks(env, userId, run, { now = Date.now() } = {}) {
  if (!env.RSS_CACHE || !env.DB) return { skipped: 'NOT_CONFIGURED' };
  if (!run?.generatedAt || !Array.isArray(run.top) || !run.top.length) return { skipped: 'NO_RUN' };

  const state = (await env.RSS_CACHE.get(stateKey(userId), 'json')) || { generatedAt: '', ids: [] };
  // 'YYYY-MM-DD HH:mm' 문자열이라 사전순 비교 = 시간순 비교
  if (state.generatedAt && run.generatedAt <= state.generatedAt) return { skipped: 'UP_TO_DATE', generatedAt: run.generatedAt };

  const items = [];
  const seen = new Set();
  for (const item of run.top) {
    if (!item?.title || !item?.link) continue;
    const articleId = item.articleId || (await hashArticleId(item.link));
    if (seen.has(articleId)) continue;
    seen.add(articleId);
    items.push({ ...item, articleId });
  }
  const newIds = items.map((i) => i.articleId);
  const prevIds = (state.ids || []).filter((id) => !seen.has(id)); // 새 Top 10에도 있으면 그대로 둔다

  // 1) 리셋 대상: 직전 회차 자동 스크랩 중 북마크가 꺼져 있는 것
  let removable = [];
  if (prevIds.length) {
    const marks = prevIds.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT p.article_id FROM picked_articles p
         LEFT JOIN user_article_status s ON s.user_id = p.user_id AND s.article_id = p.article_id
        WHERE p.user_id = ? AND p.article_id IN (${marks}) AND COALESCE(s.is_bookmarked, 0) = 0`
    )
      .bind(userId, ...prevIds)
      .all();
    removable = (results || []).map((r) => r.article_id);
  }

  // 2) 새 Top 10 중 아직 스크랩에 없는 것 (이미 있는 건 직접 스크랩했거나 직전 회차에도 넣은 것)
  const stmts = [];
  const addedIds = [];
  if (items.length) {
    const marks = newIds.map(() => '?').join(',');
    const [{ results: alreadyPicked }, { results: archived }] = await Promise.all([
      env.DB.prepare(`SELECT article_id FROM picked_articles WHERE user_id = ? AND article_id IN (${marks})`)
        .bind(userId, ...newIds)
        .all(),
      // Today News가 묶는 피드 이름(사용자가 붙인 이름)·발행일은 아카이브에서
      env.DB.prepare(
        `SELECT a.article_id, a.pub_date, COALESCE(uf.title, a.feed_title) AS feed_title
           FROM archived_articles a
           LEFT JOIN user_feeds uf ON uf.feed_id = a.feed_id AND uf.user_id = ?
          WHERE a.article_id IN (${marks})`
      )
        .bind(userId, ...newIds)
        .all(),
    ]);
    const picked = new Set((alreadyPicked || []).map((r) => r.article_id));
    const meta = new Map((archived || []).map((r) => [r.article_id, r]));
    const digestDate = computeDigestDate(new Date(now).toISOString());
    const prevAuto = new Set(state.ids || []);

    items.forEach((item, index) => {
      if (picked.has(item.articleId)) {
        if (prevAuto.has(item.articleId)) addedIds.push(item.articleId); // 직전 회차 자동분이 다시 뽑힘 → 계속 자동분으로
        return;
      }
      const m = meta.get(item.articleId);
      stmts.push(
        env.DB.prepare(
          `INSERT INTO user_article_status (user_id, article_id, is_read, is_bookmarked, is_picked, updated_at)
           VALUES (?, ?, 0, 0, 1, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id, article_id) DO UPDATE SET is_picked = 1, updated_at = CURRENT_TIMESTAMP`
        ).bind(userId, item.articleId),
        env.DB.prepare(
          `INSERT INTO picked_articles (user_id, article_id, title, link, source, category, feed_title, pub_date, digest_date, sort_order, picked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id, article_id) DO NOTHING`
        ).bind(
          userId,
          item.articleId,
          item.title,
          item.link,
          item.source || '',
          item.category || '일반',
          m?.feed_title || item.category || '',
          m?.pub_date || item.publishedAt || '',
          digestDate,
          Number(item.order) || index + 1
        )
      );
      addedIds.push(item.articleId);
    });
  }

  for (const id of removable) {
    stmts.push(
      env.DB.prepare(
        `UPDATE user_article_status SET is_picked = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = ? AND article_id = ?`
      ).bind(userId, id),
      env.DB.prepare('DELETE FROM picked_articles WHERE user_id = ? AND article_id = ?').bind(userId, id)
    );
  }
  if (stmts.length) await env.DB.batch(stmts);

  await env.RSS_CACHE.put(stateKey(userId), JSON.stringify({ generatedAt: run.generatedAt, ids: addedIds }), {
    expirationTtl: KEEP_SECONDS,
  });
  const reallyAdded = addedIds.filter((id) => !(state.ids || []).includes(id)).length;
  return { generatedAt: run.generatedAt, added: reallyAdded, removed: removable.length };
}
