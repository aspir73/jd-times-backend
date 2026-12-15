/**
 * 짧은 기사 링크 (2026-12-09 사용자 요청: 메시지로 복사할 때 긴 원문 주소 때문에 알아보기 어려움).
 *
 *   https://news-api.lifedeck.dev/s/<기사ID 앞 10자>  →  302 → 원문 주소
 *
 * 새 테이블·KV 쓰기 없이 보관 기사(archived_articles)의 기사ID(SHA-256 hex) 앞부분으로 찾는다.
 * 대시보드 Top 10 항목에는 시트의 링크가 보관 기사의 링크와 같을 때만 shortId를 붙인다
 * (유료 기사를 무료 기사로 바꿔 싣는 등 기사ID와 링크가 어긋난 항목은 짧은 링크가 엉뚱한 곳으로 가므로 제외 — 앱은 원래 링크를 쓴다).
 */

import { isJunkArticleUrl } from './utils/articleText.js';

export const SHORT_ID_LENGTH = 10;
const SHORT_PATH = /^\/s\/([0-9a-f]{8,64})$/;

const TRACKING_PARAM = /^(utm_[a-z0-9_]*|fbclid|gclid|dclid|msclkid|igshid|mc_cid|mc_eid|_hsenc|_hsmi|yclid|ref_src|spm)$/i;

/** 추적용 쿼리(utm_*, fbclid …)와 #조각을 뗀다. 다른 쿼리는 그대로 둔다. 주소가 아니면 그대로 돌려준다. */
export function stripTracking(url) {
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/** 비교용 정규화: 추적 파라미터·조각·끝 슬래시를 뗀 주소 */
function comparable(url) {
  return stripTracking(String(url || '').trim()).replace(/\/$/, '');
}

/** 기사ID 앞부분으로 보관 기사 한 건을 찾는다 (PK 범위 조회 — 전체 스캔 없음) */
async function findByPrefix(env, prefix) {
  return env.DB.prepare(
    `SELECT article_id, link, original_link FROM archived_articles
      WHERE article_id >= ? AND article_id < ? LIMIT 1`
  )
    .bind(prefix, `${prefix}g`) // 'g'는 hex 문자 다음 글자
    .first();
}

/** 열어 줄 주소: 변환된 원문이 있으면 원문, 없으면 저장된 링크 (http/https만) */
export function pickTarget(row) {
  // 사진 팝업·스크립트 같은 기사 아닌 주소(변환 결과가 이럴 때가 있음 — 전자신문 image_popup)는 건너뛴다
  const candidates = [row?.original_link, row?.link].filter((l) => l && !isJunkArticleUrl(l));
  const target = candidates.find((l) => !/^https?:\/\/news\.google\.com\//i.test(l)) || candidates[0];
  if (!target || !/^https?:\/\//i.test(target)) return null;
  return stripTracking(target);
}

// 링크 미리보기·검색·모니터링 봇 (카톡·슬랙·페이스북·텔레그램 등은 메시지에 올라온 순간 주소를 한 번 연다)
// 카톡·라인·네이버 앱 안의 브라우저는 사람 클릭이라 'kakaotalk'·'line'·'naver' 단독은 봇으로 보지 않는다 (미리보기는 kakaotalk-scrap·Yeti·LinkPreview 등)
const BOT_UA = /bot|crawl|spider|slurp|preview|facebookexternalhit|kakaotalk-scrap|slack|telegram|whatsapp|discord|skype|yeti|daumoa|embedly|google-|apis-google|curl|wget|python|java\/|go-http|okhttp|node-fetch|axios|uptime|monitor|headless|^dart\//i;

/** 사람 클릭이 아닌 요청(미리보기 봇 등)이거나 User-Agent가 없으면 true */
export function isBotUserAgent(ua) {
  const s = String(ua || '').trim();
  return !s || BOT_UA.test(s);
}

/** 클릭 1건 기록 (D1 쓰기 1행). 실패해도 이동에는 영향 없게 호출하는 쪽에서 catch한다. */
export async function recordClick(env, articleId, ua, run = null) {
  await env.DB.prepare('INSERT INTO short_link_clicks (article_id, is_bot, ua) VALUES (?, ?, ?)')
    .bind(articleId, isBotUserAgent(ua) ? 1 : 0, packUa(ua, run))
    .run();
}

// 어느 회차 메시지에서 열렸는지(2026-12-15): 링크 끝의 ?r=0700|1230|1630. 새 컬럼(D1 변경) 없이 ua 칸 끝에 '|r=0700'으로 붙여 둔다.
// 같은 기사·같은 ua·같은 회차끼리만 10초 묶음이 적용되고, 회차 표시가 없는 예전 클릭은 그대로 둔다.
const RUN_PARAM = /^[0-9]{4}$/;
export function parseRunParam(value) {
  return RUN_PARAM.test(String(value || '')) ? String(value) : null;
}
export function packUa(ua, run) {
  const base = String(ua || '').slice(0, run ? 100 : 120);
  return run ? `${base}|r=${run}` : base;
}

// 메신저가 대화방 참여자 수만큼 같은 순간에 미리보기를 열어 클릭 수가 부풀려진다 (2026-12-10: 사내 메신저가 같은 초에 12번).
// 같은 기사·같은 User-Agent가 REPEAT_SECONDS 안에 이어지면 1번으로 센다. 원본 행은 지우지 않고 집계할 때만 묶는다.
const REPEAT_SECONDS = 10;
const COLLAPSED_CLICKS = `WITH ordered AS (
  SELECT article_id, clicked_at, is_bot, ua,
         LAG(clicked_at) OVER (PARTITION BY article_id, ua ORDER BY clicked_at, id) AS prev
    FROM short_link_clicks WHERE clicked_at >= datetime('now', ?)
), clicks AS (
  SELECT article_id, clicked_at, is_bot, ua FROM ordered
   WHERE prev IS NULL OR CAST(strftime('%s', clicked_at) AS INTEGER) - CAST(strftime('%s', prev) AS INTEGER) > ${REPEAT_SECONDS}
)`;

/** 기사별 클릭 수 (최근 days일): 사람 클릭·봇 클릭·마지막 클릭. 사람 클릭 많은 순. */
export async function getClickStats(env, { days = 7, limit = 50 } = {}) {
  const d = Math.min(Math.max(Number(days) || 7, 1), 90);
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const { results } = await env.DB.prepare(
    `${COLLAPSED_CLICKS}
     SELECT c.article_id, a.title, a.source,
            SUM(CASE WHEN c.is_bot = 0 THEN 1 ELSE 0 END) AS human_clicks,
            SUM(CASE WHEN c.is_bot = 1 THEN 1 ELSE 0 END) AS bot_clicks,
            MAX(c.clicked_at) AS last_click
       FROM clicks c LEFT JOIN archived_articles a ON a.article_id = c.article_id
      GROUP BY c.article_id
      ORDER BY human_clicks DESC, bot_clicks DESC
      LIMIT ?`
  )
    .bind(`-${d} days`, n)
    .all();
  // 일별(KST) 클릭 수 — 대시보드 추이용
  const { results: daily } = await env.DB.prepare(
    `${COLLAPSED_CLICKS}
     SELECT date(clicked_at, '+9 hours') AS day,
            SUM(CASE WHEN is_bot = 0 THEN 1 ELSE 0 END) AS human_clicks,
            SUM(CASE WHEN is_bot = 1 THEN 1 ELSE 0 END) AS bot_clicks
       FROM clicks
      GROUP BY day ORDER BY day`
  )
    .bind(`-${d} days`)
    .all();
  // 회차별(KST 날짜 × 회차) 클릭 수 — 공유 메시지의 ?r= 표시가 있는 클릭만
  const { results: byRun } = await env.DB.prepare(
    `${COLLAPSED_CLICKS}
     SELECT date(clicked_at, '+9 hours') AS day, substr(ua, instr(ua, '|r=') + 3, 4) AS run,
            SUM(CASE WHEN is_bot = 0 THEN 1 ELSE 0 END) AS human_clicks,
            SUM(CASE WHEN is_bot = 1 THEN 1 ELSE 0 END) AS bot_clicks
       FROM clicks WHERE instr(ua, '|r=') > 0
      GROUP BY day, run ORDER BY day DESC, run`
  )
    .bind(`-${d} days`)
    .all();
  const totals = (daily || []).reduce(
    (t, r) => ({ human: t.human + (r.human_clicks || 0), bot: t.bot + (r.bot_clicks || 0) }),
    { human: 0, bot: 0 }
  );
  return { days: d, totals, daily: daily || [], byRun: byRun || [], items: results || [] };
}

/** GET|HEAD /s/:id 처리. 해당 경로가 아니면 null을 돌려준다. 로그인·API 키 없이 열린다. */
export async function handleShortLink(request, env, pathname, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const match = SHORT_PATH.exec(pathname);
  if (!match) return null;
  const row = env.DB ? await findByPrefix(env, match[1]) : null;
  const target = pickTarget(row);
  if (!target) {
    return new Response('링크를 찾을 수 없습니다.', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  // 클릭 기록 — 이동을 늦추거나 막지 않도록 응답 뒤에 쓰고, 실패는 무시한다 (HEAD는 기록하지 않음)
  if (request.method === 'GET' && row?.article_id) {
    const run = parseRunParam(new URL(request.url).searchParams.get('r'));
    const log = recordClick(env, row.article_id, request.headers.get('User-Agent'), run).catch((err) =>
      console.log('[short-link] 클릭 기록 실패:', String(err?.message || err))
    );
    if (ctx?.waitUntil) ctx.waitUntil(log);
    else await log;
  }
  return new Response(null, {
    status: 302,
    headers: { Location: target, 'Cache-Control': 'public, max-age=3600', 'Referrer-Policy': 'no-referrer' },
  });
}

/**
 * [{articleId, link}] 중 보관 기사와 링크가 일치하는 것의 짧은 ID를 돌려준다 (Map: articleId → shortId).
 * D1 읽기만(쓰기 없음). 한 번에 최대 maxIds개까지만 확인한다(D1 바인딩 100개·서브리퀘스트 한도 때문). 실패하면 빈 Map.
 */
export async function shortIdsFor(env, items, { maxIds = 360 } = {}) {
  const result = new Map();
  if (!env.DB) return result;
  const links = new Map();
  for (const it of items || []) {
    if (it?.articleId && it?.link && !links.has(it.articleId)) links.set(it.articleId, it.link);
  }
  const ids = [...links.keys()].slice(0, maxIds);
  try {
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const marks = chunk.map(() => '?').join(',');
      const { results } = await env.DB.prepare(
        `SELECT article_id, link, original_link FROM archived_articles WHERE article_id IN (${marks})`
      )
        .bind(...chunk)
        .all();
      for (const row of results || []) {
        const link = links.get(row.article_id);
        if ([row.original_link, row.link].some((l) => l && comparable(l) === comparable(link))) {
          result.set(row.article_id, row.article_id.slice(0, SHORT_ID_LENGTH));
        }
      }
    }
  } catch (err) {
    console.log('[short-link] shortId 붙이기 실패:', String(err?.message || err));
    return new Map();
  }
  return result;
}

/**
 * 스크랩하면서 알아낸 원문 주소를 보관 기사에 적어 둔다 (2026-12-11).
 * 예약 변환 전에 스크랩한 구글 뉴스 기사는 보관 기사에 원문 주소가 없어 스크랩 링크(원문)와 어긋나고, 짧은 링크가 붙지 않는다.
 * 저장된 구글 링크가 요청한 링크와 같고 원문이 아직 비어 있을 때만 쓴다(최대 1행).
 */
export async function rememberOriginalLink(env, { articleId, feedLink, originalLink, summary = '' }) {
  if (!env.DB || !articleId || !feedLink || originalLink === feedLink) return;
  if (!/^https?:\/\//i.test(originalLink || '') || isJunkArticleUrl(originalLink)) return;
  if (/^https?:\/\/([^/]*\.)?(news\.google\.com|googleusercontent\.com)\//i.test(originalLink)) return;
  try {
    await env.DB.prepare(
      `UPDATE archived_articles SET original_link = ?, summary = COALESCE(NULLIF(?, ''), summary)
        WHERE article_id = ? AND link = ? AND original_link IS NULL`
    )
      .bind(originalLink, summary, articleId, feedLink)
      .run();
  } catch (err) {
    console.log('[short-link] 원문 주소 저장 실패:', String(err?.message || err));
  }
}

/** 대시보드 회차들의 Top 10 항목에 shortId를 붙인다 (보관 기사와 링크가 일치하는 항목만). */
export async function attachShortIds(env, runs) {
  if (!Array.isArray(runs)) return runs;
  const map = await shortIdsFor(env, runs.flatMap((r) => r?.top || []));
  if (!map.size) return runs;
  return runs.map((run) => ({
    ...run,
    top: (run.top || []).map((item) => (item?.articleId && map.has(item.articleId) ? { ...item, shortId: map.get(item.articleId) } : item)),
  }));
}
