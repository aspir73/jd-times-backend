/**
 * Today 대시보드의 "꼭 볼 기사 Top 10"을 어드민의 내 스크랩(Today News 스크랩)에 자동으로 넣는다.
 * 규칙 (2026-12-07 사용자 결정):
 * - 그날(KST) 처음 들어온 회차(보통 07:00)부터 새로 시작한다. 전날 스크랩은 지우지 않고 전날 칸에 남는다
 *   (스크랩 마감이 그날 23:59라 날짜별 칸이 나뉨 — '오늘' 화면엔 오늘 것만 보임).
 * - 같은 날 다음 회차(12:00·16:30)의 새 기사는 자동 스크랩 묶음 맨 위에 순위대로 쌓는다. 이미 넣은 기사는 그 자리에 둔다.
 * - 스크랩만 한다 (북마크는 켜지 않음 — 하루 최대 30건이 북마크에 쌓여 직접 북마크한 기사가 묻히므로).
 * - 사용자가 그날 지운 자동 스크랩은 다음 회차에 다시 뽑혀도 넣지 않는다.
 * - 제목은 시트 제목 그대로(외신은 '[외신] 번역 제목'), 앞에 붙은 순위 번호는 뗀다.
 *   직접 스크랩해 둔 기사가 뽑히면 자동 스크랩으로 옮기고 제목을 시트 제목으로 바꾼다.
 *
 * 흐름: 어드민이 앱에서 대시보드를 불러올 때(GET /api/admin/today-dashboard) 아직 넣지 않은 그날 회차를
 * 시간순으로 모두 넣는다 (새 Cron을 만들지 않으려고 조회 시점에 맞춤 — 13시에 처음 열어도 07:00 회차가 빠지지 않음).
 * 상태(그날 처리한 회차·자동 스크랩 기사ID·지운 기사ID, 최근 날짜별 자동 스크랩 기사ID)는 KV에 사용자별로 둔다 (DB 스키마 변경 없음).
 * 앱은 autoIds로 자동 스크랩 기사에 아이콘을 붙이고 직접 스크랩한 기사와 나눠 보여 준다.
 */
import { hashArticleId } from './utils/hash.js';

const stateKey = (userId) => `today_autopick:v2:${userId}`;
const legacyKey = (userId) => `today_autopick:v1:${userId}`;
const KEEP_SECONDS = 40 * 24 * 3600;
const HISTORY_DAYS = 35;

/** 지금 한국 날짜 'YYYY-MM-DD' */
function kstDate(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 제목 앞 순위 번호('1. ', '2) ', '[3] ', '#4 ', '①') 떼기 */
export function stripRankPrefix(title) {
  return String(title || '')
    .replace(/^\s*(?:\d{1,2}\s*[.)]|\[\d{1,2}\]|#\d{1,2}|[①-⑳])\s*/, '')
    .trim();
}

function allAutoIds(history) {
  return [...new Set(Object.values(history || {}).flat())];
}

/**
 * @param {object[]} runs - getTodayDashboard()의 runs (최신순) — [{ generatedAt: 'YYYY-MM-DD HH:mm', top: [...] }]
 * @returns {Promise<{skipped?: string, added?: number, processed?: string[], autoIds: string[]}>}
 */
export async function syncTodayTopPicks(env, userId, runs, { now = Date.now() } = {}) {
  if (!env.RSS_CACHE || !env.DB) return { skipped: 'NOT_CONFIGURED', autoIds: [] };
  const today = kstDate(now);

  let state = await env.RSS_CACHE.get(stateKey(userId), 'json');
  if (!state) {
    // v1(회차마다 갈아 끼우던 방식)의 오늘 자동분을 이어받는다
    const legacy = await env.RSS_CACHE.get(legacyKey(userId), 'json');
    const ids = legacy?.generatedAt?.startsWith(today) ? legacy.ids || [] : [];
    state = { date: today, processed: [], ids, dismissed: [], history: ids.length ? { [today]: ids } : {} };
  }
  if (state.date !== today) {
    // 그날 첫 회차 → 새로 시작 (전날 스크랩은 전날 칸에 그대로)
    state = { date: today, processed: [], ids: [], dismissed: [], history: state.history || {} };
  }
  const cutoff = kstDate(now - HISTORY_DAYS * 24 * 3600 * 1000);
  state.history = Object.fromEntries(Object.entries(state.history || {}).filter(([d]) => d >= cutoff));

  const pending = (Array.isArray(runs) ? runs : [])
    .filter((r) => r?.generatedAt?.startsWith(today) && Array.isArray(r.top) && r.top.length)
    .filter((r) => !state.processed.includes(r.generatedAt))
    .sort((a, b) => a.generatedAt.localeCompare(b.generatedAt));

  // 사용자가 지운 자동 스크랩 찾기 (오늘 칸에서 사라진 것)
  let dirty = false;
  if (state.ids.length) {
    const marks = state.ids.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT article_id FROM picked_articles WHERE user_id = ? AND digest_date = ? AND article_id IN (${marks})`
    )
      .bind(userId, today, ...state.ids)
      .all();
    const present = new Set((results || []).map((r) => r.article_id));
    const gone = state.ids.filter((id) => !present.has(id));
    if (gone.length) {
      state.ids = state.ids.filter((id) => present.has(id));
      state.dismissed = [...new Set([...state.dismissed, ...gone])];
      dirty = true;
    }
  }

  if (!pending.length) {
    if (dirty) {
      state.history[today] = state.ids;
      await env.RSS_CACHE.put(stateKey(userId), JSON.stringify(state), { expirationTtl: KEEP_SECONDS });
    }
    return { skipped: 'UP_TO_DATE', autoIds: allAutoIds(state.history) };
  }

  // 자동 스크랩 묶음의 현재 맨 위 순서값 (새 회차는 그보다 위로)
  let minSort = 0;
  if (state.ids.length) {
    const marks = state.ids.map(() => '?').join(',');
    const row = await env.DB.prepare(
      `SELECT MIN(sort_order) AS m FROM picked_articles WHERE user_id = ? AND article_id IN (${marks})`
    )
      .bind(userId, ...state.ids)
      .first();
    if (row?.m != null) minSort = Number(row.m);
  }

  let added = 0;
  for (const run of pending) {
    const items = [];
    const seen = new Set(state.ids);
    const dismissed = new Set(state.dismissed);
    for (const item of run.top) {
      if (!item?.title || !item?.link) continue;
      const articleId = item.articleId || (await hashArticleId(item.link));
      if (seen.has(articleId) || dismissed.has(articleId)) continue;
      seen.add(articleId);
      items.push({ ...item, articleId, title: stripRankPrefix(item.title) });
    }
    state.processed.push(run.generatedAt);
    if (!items.length) continue;

    const ids = items.map((i) => i.articleId);
    const marks = ids.map(() => '?').join(',');
    const [{ results: existing }, { results: archived }] = await Promise.all([
      env.DB.prepare(`SELECT article_id FROM picked_articles WHERE user_id = ? AND article_id IN (${marks})`)
        .bind(userId, ...ids)
        .all(),
      env.DB.prepare(
        `SELECT a.article_id, a.pub_date, COALESCE(uf.title, a.feed_title) AS feed_title
           FROM archived_articles a
           LEFT JOIN user_feeds uf ON uf.feed_id = a.feed_id AND uf.user_id = ?
          WHERE a.article_id IN (${marks})`
      )
        .bind(userId, ...ids)
        .all(),
    ]);
    const picked = new Set((existing || []).map((r) => r.article_id));
    const meta = new Map((archived || []).map((r) => [r.article_id, r]));

    const base = minSort - items.length;
    const stmts = [];
    items.forEach((item, index) => {
      const sortOrder = base + index;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO user_article_status (user_id, article_id, is_read, is_bookmarked, is_picked, updated_at)
           VALUES (?, ?, 0, 0, 1, CURRENT_TIMESTAMP)
           ON CONFLICT(user_id, article_id) DO UPDATE SET is_picked = 1, updated_at = CURRENT_TIMESTAMP`
        ).bind(userId, item.articleId)
      );
      if (picked.has(item.articleId)) {
        // 직접 스크랩했거나 다른 날 칸에 있던 기사 → 오늘 자동 스크랩 묶음으로 옮기고 시트 제목으로
        stmts.push(
          env.DB.prepare(
            `UPDATE picked_articles SET title = ?, digest_date = ?, sort_order = ? WHERE user_id = ? AND article_id = ?`
          ).bind(item.title, today, sortOrder, userId, item.articleId)
        );
      } else {
        const m = meta.get(item.articleId);
        stmts.push(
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
            today,
            sortOrder
          )
        );
      }
    });
    await env.DB.batch(stmts);
    minSort = base;
    state.ids = [...state.ids, ...ids];
    added += ids.length;
  }

  state.history[today] = state.ids;
  await env.RSS_CACHE.put(stateKey(userId), JSON.stringify(state), { expirationTtl: KEEP_SECONDS });
  return { added, processed: state.processed, autoIds: allAutoIds(state.history) };
}
