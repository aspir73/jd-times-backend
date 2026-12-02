/**
 * CEO 보고로 뽑힌 기사를 소유자(EXPORT_USER_ID, 기본 1)의 Today News 스크랩 + 북마크로 자동 등록.
 *
 * 흐름: 07:00 KST Claude 예약 작업이 시트 "CEO 보고" 탭을 채움 → 아침 수집 Cron(07:30·08:00·08:30·09:30 KST)
 * 이 끝날 때마다 importCeoPicks()가 오늘 보고분을 읽어 아직 안 넣은 기사만 넣는다.
 * 10:00 Today News 마감 전이라 오늘 다이제스트에 들어간다 (주말 보고분은 규칙대로 다음 월요일).
 *
 * 한 번 넣은 기사ID는 KV에 기록해 두고 다시 넣지 않는다 — 사용자가 스크랩/북마크를 해제하면 그대로 존중.
 * 이미 직접 스크랩해 둔 기사는 스크랩 기록(다이제스트 날짜·순서)을 건드리지 않고 북마크만 켠다.
 */
import { getCeoReport } from './ceoReport.js';
import { computeDigestDate } from './utils/digestDate.js';
import { hashArticleId } from './utils/hash.js';

const importedKey = (date) => `ceo_autopick:v1:${date}`;
const KEEP_SECONDS = 3 * 24 * 3600;

/** epoch ms → KST 'YYYY-MM-DD' */
function kstDate(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 아침 수집 Cron 중 CEO 보고가 나온 뒤(07:30 KST~)의 실행인지 */
export function isCeoAutoPickRun(event) {
  const t = new Date(event.scheduledTime);
  const h = t.getUTCHours();
  const m = t.getUTCMinutes();
  if (event.cron === '*/30 21-23 * * *') return h > 22 || (h === 22 && m >= 30);
  return event.cron === '30 0 * * *';
}

/**
 * @returns {Promise<{skipped?:string, date?:string, added?:number, bookmarkedOnly?:number}>}
 */
export async function importCeoPicks(env, { now = Date.now() } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) return { skipped: 'NOT_CONFIGURED' };
  const userId = Number(env.EXPORT_USER_ID || 1);
  const date = kstDate(now);

  const { reports } = await getCeoReport(env, { days: 1, force: true });
  const today = (reports || []).find((r) => r.date === date);
  if (!today?.items?.length) return { skipped: 'NO_REPORT_YET', date };

  const done = new Set((await env.RSS_CACHE?.get(importedKey(date), 'json')) || []);
  const items = [];
  for (const item of today.items) {
    if (!item.link || !item.title) continue;
    const articleId = item.articleId || (await hashArticleId(item.link));
    if (!done.has(articleId)) items.push({ ...item, articleId });
  }
  if (!items.length) return { date, added: 0, bookmarkedOnly: 0 };

  // 사용자가 붙인 피드 이름(Today News가 이 이름으로 묶는다)·발행일은 아카이브에서
  const ids = items.map((i) => i.articleId);
  const marks = ids.map(() => '?').join(',');
  const { results: archived } = await env.DB.prepare(
    `SELECT a.article_id, a.pub_date, COALESCE(uf.title, a.feed_title) AS feed_title
       FROM archived_articles a
       LEFT JOIN user_feeds uf ON uf.feed_id = a.feed_id AND uf.user_id = ?
      WHERE a.article_id IN (${marks})`
  )
    .bind(userId, ...ids)
    .all();
  const meta = new Map((archived || []).map((r) => [r.article_id, r]));
  const { results: alreadyPicked } = await env.DB.prepare(
    `SELECT article_id FROM picked_articles WHERE user_id = ? AND article_id IN (${marks})`
  )
    .bind(userId, ...ids)
    .all();
  const picked = new Set((alreadyPicked || []).map((r) => r.article_id));

  const digestDate = computeDigestDate(new Date(now).toISOString());
  const stmts = [];
  let added = 0;
  for (const item of items) {
    const isNewPick = !picked.has(item.articleId);
    stmts.push(
      env.DB.prepare(
        `INSERT INTO user_article_status (user_id, article_id, is_read, is_bookmarked, is_picked, updated_at)
         VALUES (?, ?, 0, 1, 1, CURRENT_TIMESTAMP)
         ON CONFLICT(user_id, article_id) DO UPDATE SET is_bookmarked = 1, is_picked = 1, updated_at = CURRENT_TIMESTAMP`
      ).bind(userId, item.articleId)
    );
    if (isNewPick) {
      added++;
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
          m?.pub_date || '',
          digestDate,
          Number(item.rank) || 0
        )
      );
    }
    done.add(item.articleId);
  }
  await env.DB.batch(stmts);
  await env.RSS_CACHE?.put(importedKey(date), JSON.stringify([...done]), { expirationTtl: KEEP_SECONDS });
  return { date, added, bookmarkedOnly: items.length - added };
}
