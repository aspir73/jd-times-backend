/**
 * 매일 06:30(KST) 구글 시트 내보내기 + 그 준비 작업(수집 기사 원문 링크 변환).
 *
 * 06:30인 이유: 매일 07:00 KST에 외부 Claude 예약 작업이 이 시트를 읽어 CEO 보고 기사를 고른다
 * (src/ceoReport.js 참고) — 그 전에 여유 있게(30분) 끝내두어야 막 수집된 기사가 빠지지 않는다.
 *
 * 흐름:
 *  1) 수집 Cron이 돌 때마다 backfillOriginalLinks()가 아직 변환 안 된 새 기사 링크를 NAS 릴레이로
 *     원문 주소로 바꿔 archived_articles.original_link에 저장한다. 이때 릴레이가 기사 페이지의 설명 문구도
 *     읽어와서 summary(요약)에 저장한다 — 구글 뉴스 RSS에는 요약이 없기 때문 (무료 플랜은 한 번 실행에 외부 요청
 *     50개 제한이라 한 번에 조금씩만 — 하루 15회쯤 돌면서 하루치 수백 건을 따라잡는다).
 *  2) 06:30 KST에 sendDailyExport()가 지난 24시간 동안 처음 수집된 기사(발행 3일 이내만)를 모아
 *     Google Apps Script 웹 앱(EXPORT_WEBHOOK_URL)으로 보내고, 스크립트가 드라이브 시트에 줄을 추가한다.
 *
 * 설정(wrangler secret):
 *  - EXPORT_WEBHOOK_URL   : Apps Script 웹 앱 배포 주소 (…/exec)
 *  - EXPORT_WEBHOOK_TOKEN : Apps Script의 SHARED_TOKEN과 같은 값 (요청 본문에 실어 보내 위조 요청 차단)
 *  둘 중 하나라도 없으면 내보내기는 조용히 건너뛴다.
 * 선택(vars): EXPORT_USER_ID — 이 사용자가 구독한 피드의 기사만 내보낸다 (기본 1 = 기존 소유자/어드민)
 */
import { decodeGoogleNewsViaNasWithSummary } from './utils/googleNewsDecoder.js';
import { extractSummary } from './rss.js';

const MAX_DECODE_ATTEMPTS = 3;
/** 시트 내보내기에서 뺄 '지난 기사' 기준: 수집 시점보다 이만큼 이전에 발행된 기사 */
export const STALE_PUB_MS = 3 * 24 * 3600 * 1000;
const DECODE_CONCURRENCY = 5;

/** 06:30 내보내기 대상인지: '*\/30 21-23 * * *' 중 21:30 UTC(=06:30 KST) 실행 */
export function isDailyExportRun(event) {
  if (event.cron !== '*/30 21-23 * * *') return false;
  const t = new Date(event.scheduledTime);
  return t.getUTCHours() === 21 && t.getUTCMinutes() === 30;
}

/**
 * 변환 안 된 최근 기사 링크를 원문 주소로 바꿔 저장. 오래된 것부터 limit건.
 * 실패하면 decode_attempts만 올리고, 3번 실패한 기사는 더 시도하지 않는다.
 *
 * 대상은 06:30 시트 내보내기에 실제로 들어갈 기사로 한정한다 (변환 용량이 하루 수집량보다 작기 때문 —
 * 2026-12-03 평일 낮 매시 수집으로 바꾼 뒤 변환 전용 실행이 줄어 600건 넘게 밀렸다):
 *  - 내보내기 사용자(EXPORT_USER_ID, 기본 1)가 구독한 피드의 기사만 (다른 사용자 피드는 시트에 안 들어감)
 *  - 최근 26시간 안에 수집된 기사만 (내보내기 범위 24시간 + 여유)
 *  - 수집 시점보다 3일 넘게 앞서 발행된 기사는 제외 (내보내기에서도 빠지는 STALE_PUB_MS 기준, 발행일 모르면 포함)
 * @returns {Promise<{tried:number, decoded:number}>}
 */
export async function backfillOriginalLinks(env, limit) {
  if (!limit || limit <= 0) return { tried: 0, decoded: 0 };
  const userId = Number(env.EXPORT_USER_ID || 1);
  const { results } = await env.DB.prepare(
    `SELECT article_id, link, title FROM archived_articles
      WHERE original_link IS NULL
        AND decode_attempts < ?
        AND first_seen_at >= datetime('now', '-26 hours')
        AND link LIKE 'https://news.google.com/%'
        AND feed_id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)
        AND (pub_date_epoch IS NULL OR pub_date_epoch = 0
             OR pub_date_epoch >= (CAST(strftime('%s', first_seen_at) AS INTEGER) * 1000 - ?))
      ORDER BY first_seen_at ASC
      LIMIT ?`
  )
    .bind(MAX_DECODE_ATTEMPTS, userId, STALE_PUB_MS, limit)
    .all();
  if (!results?.length) return { tried: 0, decoded: 0 };

  const updates = [];
  let decodedCount = 0;
  for (let i = 0; i < results.length; i += DECODE_CONCURRENCY) {
    const batch = results.slice(i, i + DECODE_CONCURRENCY);
    const decoded = await Promise.all(batch.map((row) => decodeGoogleNewsViaNasWithSummary(row.link, env)));
    batch.forEach((row, idx) => {
      if (decoded[idx]) decodedCount++;
      updates.push(
        decoded[idx]
          ? // 릴레이가 기사 설명 문구를 주면 요약으로 저장 (구글 뉴스 RSS의 요약은 비어 있거나 '제목+언론사'뿐)
            env.DB.prepare(
              `UPDATE archived_articles
                  SET original_link = ?, summary = COALESCE(NULLIF(?, ''), summary), decode_attempts = decode_attempts + 1
                WHERE article_id = ?`
            ).bind(decoded[idx].url, summaryUnlessTitle(decoded[idx].summary, row.title), row.article_id)
          : env.DB.prepare(
              'UPDATE archived_articles SET decode_attempts = decode_attempts + 1 WHERE article_id = ?'
            ).bind(row.article_id)
      );
    });
  }
  await env.DB.batch(updates);
  return { tried: results.length, decoded: decodedCount };
}

/** 일부 언론사는 설명 문구에 제목만 넣는다 → 제목과 사실상 같으면 요약으로 쓰지 않는다 */
export function summaryUnlessTitle(summary, title) {
  if (!summary) return '';
  const norm = (s) => (s || '').replace(/[^\p{L}\p{N}]/gu, '');
  const s = norm(summary.replace(/^\s*\[[^\]]*\]/, ''));
  const t = norm((title || '').replace(/^\s*\[[^\]]*\]/, '')); // '[단독]' 같은 머리표는 빼고 비교
  if (!t) return summary;
  // 제목 뒤에 언론사명 정도(12자 이내)만 붙은 것도 요약이 아니다
  return s.length <= t.length + 12 && (s.includes(t) || t.includes(s)) ? '' : summary;
}

const pad = (n) => String(n).padStart(2, '0');

/** epoch ms → 'YYYY-MM-DD HH:mm' (KST) */
export function formatKst(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** SQLite CURRENT_TIMESTAMP 문자열('YYYY-MM-DD HH:MM:SS', UTC) → epoch ms */
function sqliteUtcToMs(value) {
  return value ? Date.parse(`${value.replace(' ', 'T')}Z`) : NaN;
}

/** epoch ms → SQLite 비교용 'YYYY-MM-DD HH:MM:SS' (UTC) */
function msToSqliteUtc(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * [endMs-24h, endMs) 동안 처음 수집된 기사 중, userId가 구독한 피드의 기사 목록 (오래된 순).
 * 피드 이름·카테고리는 그 사용자가 붙인 이름을 쓴다.
 */
export async function getDailyExportRows(db, { userId, endMs }) {
  const startMs = endMs - 24 * 3600 * 1000;
  const { results } = await db
    .prepare(
      `SELECT a.article_id, a.title, a.link, a.original_link, a.source, a.summary,
              a.pub_date_epoch, a.first_seen_at,
              COALESCE(uf.title, a.feed_title) AS feed_title,
              COALESCE(uf.category, a.category) AS category
         FROM archived_articles a
         JOIN user_feeds uf ON uf.feed_id = a.feed_id AND uf.user_id = ?
        WHERE a.first_seen_at >= ? AND a.first_seen_at < ?
        ORDER BY a.first_seen_at ASC, a.pub_date_epoch ASC`
    )
    .bind(userId, msToSqliteUtc(startMs), msToSqliteUtc(endMs))
    .all();

  // 수집 시점보다 3일 넘게 앞서 발행된 기사는 뺀다 — 새 피드의 첫 수집 때 몰려 들어오는 과거 기사나
  // 키워드 검색에 다시 걸린 오래된 기사 (2026-12-02 묶음은 56%가 이런 기사였다). 발행일을 모르면 남긴다.
  const fresh = (results || []).filter(
    (r) => !Number.isFinite(r.pub_date_epoch) || r.pub_date_epoch >= sqliteUtcToMs(r.first_seen_at) - STALE_PUB_MS
  );

  return fresh.map((r) => ({
    id: r.article_id,
    collectedAt: formatKst(sqliteUtcToMs(r.first_seen_at)),
    publishedAt: formatKst(r.pub_date_epoch),
    feed: r.feed_title || '',
    category: r.category || '',
    source: r.source || '',
    title: r.title || '',
    link: r.original_link || r.link,
    linkIsOriginal: !!r.original_link,
    // 예전에 저장된 '제목&nbsp;&nbsp;언론사'(구글 뉴스 RSS의 가짜 요약)나 제목만 반복한 설명은 빈 칸으로 보낸다
    summary: summaryUnlessTitle(extractSummary(r.summary, r.title, r.source), r.title).slice(0, 500),
  }));
}

/**
 * 지난 24시간 수집분을 Apps Script로 보낸다.
 * @returns {Promise<{skipped?:string, sent?:number, originalLinks?:number, response?:any}>}
 */
export async function sendDailyExport(env, { endMs = Date.now() } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) return { skipped: 'NOT_CONFIGURED' };

  const userId = Number(env.EXPORT_USER_ID || 1);
  const rows = await getDailyExportRows(env.DB, { userId, endMs });
  const exportDate = formatKst(endMs).slice(0, 10);

  const res = await fetch(env.EXPORT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: env.EXPORT_WEBHOOK_TOKEN, exportDate, rows }),
  });
  const text = await res.text();
  let response;
  try {
    response = JSON.parse(text);
  } catch {
    response = { raw: text.slice(0, 300) };
  }
  if (!res.ok || response?.ok === false) {
    throw new Error(`시트 내보내기 실패 (${res.status}): ${JSON.stringify(response).slice(0, 300)}`);
  }
  return { sent: rows.length, originalLinks: rows.filter((r) => r.linkIsOriginal).length, exportDate, response };
}
