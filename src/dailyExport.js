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
import { decodeGoogleNewsBatchViaNas, decodeGoogleNewsViaNasWithSummary } from './utils/googleNewsDecoder.js';
import { extractSummary } from './rss.js';
import { cleanLeadSummary, isJunkArticleUrl, isJunkTitle } from './utils/articleText.js';

const MAX_DECODE_ATTEMPTS = 3;
/** 시트 내보내기에서 뺄 '지난 기사' 기준: 수집 시점보다 이만큼 이전에 발행된 기사 */
export const STALE_PUB_MS = 3 * 24 * 3600 * 1000;
const DECODE_CONCURRENCY = 5;
/** 일괄 변환 요청 1번에 묻는 기사 수 (NAS 릴레이 상한 20) */
export const BATCH_SIZE = 15;
/** 한 번 실행에서 변환에 쓸 최대 시간 — 이 시간이 지나면 새 요청을 보내지 않는다 */
const BACKFILL_DEADLINE_MS = 4 * 60 * 1000;

/** 낮 시간 추가 내보내기 시각(KST 시, 정각 회차 — src/cronPlan.js) — Today News 대시보드 예약 작업(12:30·16:30)이 읽을 새 기사를 시트에 미리 넣는다 */
// 2026-12-13: 11·16시에서 늘림. 회차(07:00·12:30·16:30) 직전에 몰아 넣으면 시트 보강(K~V)이 끝나지 않아, 나눠 넣는다
export const INTRADAY_EXPORT_HOURS_KST = new Set([5, 9, 10, 11, 12, 13, 15, 16, 21]);
/** 낮 내보내기에서 원문 링크 변환을 기다려 주는 시간 — 이보다 오래된 기사는 변환이 안 됐어도 보낸다 */
// 2026-12-09: 3시간 → 1시간. 내보내기 30분 전(10:30·15:30)에 변환을 돌리므로 대부분 이미 변환돼 있고, 못 한 행만 1시간 뒤엔 그냥 보낸다
// (예전엔 3시간을 기다린 변환 안 된 행이 그대로 나가 16:00 묶음 원문 링크가 1%였다)
export const INTRADAY_READY_AGE_MS = 1 * 3600 * 1000;

/**
 * 변환 안 된 최근 기사 링크를 원문 주소로 바꿔 저장(요약도 함께). 오래된 것부터.
 * 실패하면 decode_attempts만 올리고, 3번 실패한 기사는 더 시도하지 않는다.
 *
 * requestBudget = 이번 실행에서 NAS 릴레이에 보낼 수 있는 요청 수 (무료 플랜은 실행당 외부 요청 50개 제한).
 * 릴레이의 일괄 변환(POST /decode-batch)으로 요청 1번에 BATCH_SIZE건씩 묻는다. 릴레이가 예전 버전이라
 * 일괄 변환이 안 되면 1건씩(요청 1번에 1건) 변환으로 돌아간다. 실행 시간이 deadlineMs를 넘으면 새 요청을 멈춘다.
 * 묶음마다 바로 저장하므로 중간에 끊겨도 처리한 만큼은 남는다.
 *
 * 대상은 06:30 시트 내보내기에 실제로 들어갈 기사로 한정한다 (2026-12-03 평일 낮 매시 수집으로 바꾼 뒤 변환이 밀려
 * 12/4 내보내기 원문 링크가 63%, 18시 이후 수집분은 0%였다):
 *  - 내보내기 사용자(EXPORT_USER_ID, 기본 1)가 구독한 피드의 기사만 (다른 사용자 피드는 시트에 안 들어감)
 *  - 최근 26시간 안에 수집된 기사만 (내보내기 범위 24시간 + 여유)
 *  - 수집 시점보다 3일 넘게 앞서 발행된 기사는 제외 (내보내기에서도 빠지는 STALE_PUB_MS 기준, 발행일 모르면 포함)
 * @returns {Promise<{tried:number, decoded:number, requests:number, batch:boolean}>}
 */
export async function backfillOriginalLinks(env, requestBudget, { batchSize = BATCH_SIZE, deadlineMs = BACKFILL_DEADLINE_MS } = {}) {
  const empty = { tried: 0, decoded: 0, requests: 0, batch: false };
  if (!requestBudget || requestBudget <= 0) return empty;
  const startedAt = Date.now();
  const userId = Number(env.EXPORT_USER_ID || 1);
  const { results } = await env.DB.prepare(
    `SELECT article_id, link, title FROM archived_articles
      WHERE original_link IS NULL
        AND decode_attempts < ?
        AND first_seen_at >= datetime('now', '-26 hours')
        -- 실패한 기사는 바로 다시 묻지 않는다: 수집 후 2시간·4시간이 지나야 다음 시도 (수집 직후 변환으로 30분마다 돌아서,
        -- 구글이 잠깐 막으면 1~2시간 만에 3번을 다 써 버릴 수 있다)
        AND first_seen_at <= datetime('now', '-' || (decode_attempts * 2) || ' hours')
        AND link LIKE 'https://news.google.com/%'
        -- 릴레이는 2,048자 넘는 주소가 한 건이라도 있으면 묶음 전체를 400으로 거절한다 (2026-12-21: 2,202자 링크 1건이 맨 앞 묶음에 걸려 변환이 15시간 멈춤)
        AND length(link) < 2048
        AND feed_id IN (SELECT feed_id FROM user_feeds WHERE user_id = ?)
        AND (pub_date_epoch IS NULL OR pub_date_epoch = 0
             OR pub_date_epoch >= (CAST(strftime('%s', first_seen_at) AS INTEGER) * 1000 - ?))
      ORDER BY first_seen_at ASC
      LIMIT ?`
  )
    .bind(MAX_DECODE_ATTEMPTS, userId, STALE_PUB_MS, requestBudget * batchSize)
    .all();
  if (!results?.length) return empty;

  let requests = 0;
  let next = 0;
  let tried = 0;
  let decodedCount = 0;
  let batchMode = null; // null = 아직 모름, true = 일괄 변환 됨, false = 예전 릴레이(1건씩)

  const save = async (rows, decoded) => {
    tried += rows.length;
    const updates = rows.map((row, idx) => {
      if (decoded[idx]) decodedCount++;
      return decoded[idx]
        ? // 릴레이가 기사 설명 문구를 주면 요약으로 저장 (구글 뉴스 RSS의 요약은 비어 있거나 '제목+언론사'뿐)
          env.DB.prepare(
            `UPDATE archived_articles
                SET original_link = ?, summary = COALESCE(NULLIF(?, ''), summary), decode_attempts = decode_attempts + 1
              WHERE article_id = ?`
          ).bind(decoded[idx].url, summaryUnlessTitle(decoded[idx].summary, row.title), row.article_id)
        : env.DB.prepare('UPDATE archived_articles SET decode_attempts = decode_attempts + 1 WHERE article_id = ?').bind(
            row.article_id
          );
    });
    await env.DB.batch(updates);
  };

  while (next < results.length && requests < requestBudget && Date.now() - startedAt < deadlineMs) {
    if (batchMode !== false) {
      const rows = results.slice(next, next + batchSize);
      requests++;
      const decoded = await decodeGoogleNewsBatchViaNas(rows.map((r) => r.link), env);
      if (decoded === 'UNSUPPORTED' && batchMode === null) {
        batchMode = false; // 예전 릴레이 → 아래에서 1건씩
        continue;
      }
      // NAS·터널 장애(첫 묶음 포함) → 기사 탓이 아니므로 시도 횟수를 올리지 않고 멈춘다 (다음 실행에 다시)
      if (!Array.isArray(decoded)) break;
      batchMode = true;
      next += rows.length;
      await save(rows, decoded);
    } else {
      const rows = results.slice(next, next + Math.min(DECODE_CONCURRENCY, requestBudget - requests));
      requests += rows.length;
      next += rows.length;
      await save(rows, await Promise.all(rows.map((row) => decodeGoogleNewsViaNasWithSummary(row.link, env))));
    }
  }
  return { tried, decoded: decodedCount, requests, batch: batchMode === true };
}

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

function isGoogleNewsLink(link) {
  return /^https?:\/\/news\.google\.com\//i.test(link || '');
}

/** 사이트 소개문 판별에 쓰는 기간 */
const BOILERPLATE_WINDOW_MS = 14 * 24 * 3600 * 1000;

/**
 * 기사 내용이 아니라 언론사 사이트 소개문인 설명들 ('언론사\u0000설명' 집합).
 * 일부 언론사는 모든 기사 페이지에 같은 og:description(예: "연합뉴스 한민족센터는 동포 관련 뉴스와…")을 넣는다.
 * 기준: 최근 14일 동안 같은 언론사의 서로 다른 제목 기사 3건 이상에 똑같이 붙은 설명.
 * 2건은 제외한다 — 같은 기사를 제목만 고쳐 다시 올린 경우가 흔하고 그때 설명은 진짜 요약이다(12/5 실측).
 * 같은 언론사로 한정하는 이유: 통신사 기사를 받아쓴 여러 매체는 첫 문장이 같아도 진짜 요약이다.
 */
export async function getBoilerplateSummaries(db, endMs) {
  const { results } = await db
    .prepare(
      `SELECT source, summary FROM archived_articles
        WHERE first_seen_at >= ? AND first_seen_at < ? AND summary IS NOT NULL AND length(summary) >= 20
        GROUP BY source, summary
       HAVING COUNT(DISTINCT title) >= 3`
    )
    .bind(msToSqliteUtc(endMs - BOILERPLATE_WINDOW_MS), msToSqliteUtc(endMs))
    .all();
  return new Set((results || []).map((r) => `${r.source || ''}\u0000${r.summary}`));
}

/**
 * [endMs-24h, endMs) 동안 처음 수집된 기사 중, userId가 구독한 피드의 기사 목록 (오래된 순).
 * 피드 이름·카테고리는 그 사용자가 붙인 이름을 쓴다.
 */
export async function getDailyExportRows(db, { userId, endMs, readyOnly = false }) {
  const startMs = endMs - 24 * 3600 * 1000;
  const { results } = await db
    .prepare(
      `SELECT a.article_id, a.title, a.link, a.original_link, a.source, a.summary,
              a.pub_date_epoch, a.first_seen_at, a.decode_attempts,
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
  let fresh = (results || []).filter(
    (r) => !Number.isFinite(r.pub_date_epoch) || r.pub_date_epoch >= sqliteUtcToMs(r.first_seen_at) - STALE_PUB_MS
  );

  // 낮 추가 내보내기: 아직 원문 링크 변환을 기다리는 기사는 이번엔 빼고 다음 내보내기에 보낸다.
  // Apps Script는 이미 들어간 행을 고치지 않으므로, 변환 전에 보내면 구글 뉴스 링크·빈 요약으로 굳어 버린다
  // (CEO 보고 품질도 같이 떨어짐). 변환이 끝났거나(원문 링크), 원래 원문이거나, 3번 실패로 포기했거나,
  // 수집된 지 1시간이 지난 기사만 보낸다.
  if (readyOnly) {
    fresh = fresh.filter(
      (r) =>
        !!r.original_link ||
        !isGoogleNewsLink(r.link) ||
        (r.decode_attempts ?? 0) >= MAX_DECODE_ATTEMPTS ||
        endMs - sqliteUtcToMs(r.first_seen_at) >= INTRADAY_READY_AGE_MS
    );
  }

  // 기사가 아닌 항목(제목이 언론사 이름뿐, 봇 차단 스크립트·사진 팝업 주소)은 시트에 보내지 않는다 (2026-12-07)
  fresh = fresh.filter((r) => !isJunkTitle(r.title, r.source) && !isJunkArticleUrl(r.original_link || r.link));

  const boilerplate = await getBoilerplateSummaries(db, endMs);

  return fresh.map((r) => ({
    id: r.article_id,
    collectedAt: formatKst(sqliteUtcToMs(r.first_seen_at)),
    publishedAt: formatKst(r.pub_date_epoch),
    feed: r.feed_title || '',
    category: r.category || '',
    source: r.source || '',
    title: r.title || '',
    link: r.original_link || r.link,
    // 구글 뉴스를 거치지 않는 피드(예: 삼성 뉴스룸 RSS)는 처음부터 원문 주소라 변환 없이도 원문이다
    linkIsOriginal: !!r.original_link || !isGoogleNewsLink(r.link),
    // 예전에 저장된 '제목&nbsp;&nbsp;언론사'(구글 뉴스 RSS의 가짜 요약)나 제목만 반복한 설명은 빈 칸으로 보낸다
    // 같은 언론사 여러 기사에 똑같이 붙은 설명(사이트 소개문)도 빈 칸으로 보낸다
    summary: boilerplate.has(`${r.source || ''}\u0000${r.summary || ''}`)
      ? ''
      : summaryUnlessTitle(cleanLeadSummary(extractSummary(r.summary, r.title, r.source)), r.title).slice(0, 500),
  }));
}

/**
 * 06:30 내보내기의 끝 시각 — 같은 실행에서 방금 수집한 기사까지 넣으려고 실행 예정 시각(06:30:00)이 아니라
 * 수집이 끝난 지금으로 한다. 예전엔 06:30:00에서 잘라 그 실행이 수집한 기사(예: 06:30:47 수집)가 11:00 내보내기까지
 * 시트에 없어서 07:00 대시보드 회차 후보에서 빠졌다 (2026-12-08 TechCrunch 엔비디아·베이징 기사).
 * 24시간 창의 앞쪽이 몇 분 밀려 겹치는 기사는 Apps Script가 기사ID로 건너뛴다.
 */
export function dailyExportEndMs(scheduledTime, now = Date.now()) {
  return Math.max(scheduledTime, now);
}

/**
 * 지난 24시간 수집분을 Apps Script로 보낸다.
 * @returns {Promise<{skipped?:string, sent?:number, originalLinks?:number, response?:any}>}
 */
export async function sendDailyExport(env, { endMs = Date.now(), readyOnly = false } = {}) {
  if (!env.EXPORT_WEBHOOK_URL || !env.EXPORT_WEBHOOK_TOKEN) return { skipped: 'NOT_CONFIGURED' };

  const userId = Number(env.EXPORT_USER_ID || 1);
  const rows = await getDailyExportRows(env.DB, { userId, endMs, readyOnly });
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
  return { sent: rows.length, originalLinks: rows.filter((r) => r.linkIsOriginal).length, exportDate, readyOnly, response };
}
