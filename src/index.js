import { fetchArticlesForFeed, fetchGoogleFeeds, fetchOutletFeedsViaNas, getFetchCount, isGoogleNewsFeed } from './rss.js';
import { groupArticles, groupArticlesHybrid, HYBRID_EMBEDDING_MAX_N, scoreClusterHotness } from './grouping.js';
import { hashArticleId } from './utils/hash.js';
import { formatKstDisplay } from './utils/kstDisplay.js';
import { decodeGoogleNewsUrl, decodeGoogleNewsViaNasWithSummary } from './utils/googleNewsDecoder.js';
import { computeEmbeddings } from './utils/embeddings.js';
import { getSystemStatus } from './systemStatus.js';
import { backfillOriginalLinks, dailyExportEndMs, sendDailyExport, summaryUnlessTitle } from './dailyExport.js';
import { CRON, planCronRun } from './cronPlan.js';
import { getFeedOwnerId, getVisibleFeed, getVisibleFeeds, setMemberVisible } from './memberFeeds.js';
import { CeoReportError, getCeoReport } from './ceoReport.js';
import { getTodayDashboard, stripInsights } from './todayDashboard.js';
import { PERMISSION_DEFS, getMemberPermissions, permissionsFor, setMemberPermissions } from './memberPermissions.js';
import { syncTodayTopPicks } from './todayAutoPick.js';
import {
  addEvent,
  EventInputError,
  getEventDetail,
  getEventList,
  getScheduleSignals,
  syncEventFeeds,
  updateEvent,
} from './eventRadar.js';
import { getClickStats, handleShortLink, rememberOriginalLink, shortIdsFor } from './shortLink.js';
import { applyChineseTitleTranslations, isForeignTitle, translateTitleIfForeign } from './utils/translateTitle.js';
import { BREAKING_SEARCH_QUERY, detectBreaking, getBreaking, toExtraArticles } from './breakingNews.js';
import { postToMessenger, sendLatestRunToMessenger, sendSlotToMessenger } from './messengerNotify.js';
import { addSubscription, removeSubscription, sendPushToAll } from './webPush.js';

/**
 * 매시 정각 Cron (wrangler.toml crons와 같은 문자열이어야 함).
 * 시간대표(src/collectSchedule.js — 평일 낮은 매시, 그 밖은 3시간마다)에 든 시각에는 전체 수집, 나머지 시각에는 원문 링크 변환만 한다.
 * (무료 플랜은 계정당 Cron 5개 제한이라 변환 전용 Cron을 따로 둘 수 없어 하나로 합침)
 */
// 외부 요청 50개 한도 안. NAS 릴레이 일괄 변환이면 요청 1개에 15건(실제로는 실행 시간 4분 상한이 먼저 걸림), 예전 릴레이면 1건
const DECODE_ONLY_BUDGET = 45;
// 수집하지 않는 시각의 속보 검색 1개(NAS 릴레이 실패 시 직접 요청까지 최대 2개) + 속보 푸시 알림 몫
const BREAKING_REQUEST_RESERVE = 4;
// 매 실행의 한도 사용량 확인(1) + 알림 푸시(어드민 기기 몇 대)
const USAGE_ALERT_REQUEST_RESERVE = 3;
// 사내 메신저 전송(웹훅 1 + 대시보드가 낡았을 때 시트 읽기 최대 3)
const MESSENGER_REQUEST_RESERVE = 4;
// 흐름 고장 점검(src/pipelineWatch.js): NAS·앱 확인 최대 2번씩 + 시트 1 (대부분 KV 저장본이라 0~2개)
const WATCH_REQUEST_RESERVE = 4;
// 수집 실행에서 링크 변환에 쓸 수 있는 요청 = 50 - 수집에 실제로 쓴 수 - 속보 몫 - 여유 - (내보내기가 있으면 그 몫)
const SUBREQUEST_LIMIT = 50;
const SUBREQUEST_MARGIN = 3; // 리다이렉트 등 세지 못하는 요청
const EXPORT_REQUEST_RESERVE = 3; // Apps Script 호출 + 리다이렉트
import {
  verifyGoogleIdToken,
  upsertGoogleUser,
  createSession,
  getSessionUser,
  deleteSession,
  deleteAllSessionsForUser,
  publicUser,
} from './auth.js';
import { saveFallbackUser, getFallbackUser, deleteFallbackUser } from './authFallback.js';
import { checkUsageAlert } from './usageAlert.js';
import { checkPipeline, previewPipeline } from './pipelineWatch.js';
import {
  getSubscribedFeeds,
  getPriorityFeedIds,
  recordFeedFetchResults,
  getUserFeeds,
  subscribeUserToFeed,
  updateUserFeed,
  unsubscribeUserFeed,
  FeedConflictError,
  getStatusMap,
  upsertArticleStatus,
  bulkUpsertArticleStatus,
  addPick,
  removePick,
  getPicks,
  updatePickOrder,
  upsertArchivedArticles,
  getArchivedState,
  getArchivedArticles,
  resetDailyMarkers,
  clearOldEmbeddings,
  listUsersWithStats,
  getUserById,
  updateUserByAdmin,
  listFeedCatalog,
  assignFeedToUsers,
  deleteFeedCompletely,
  getAdminStats,
} from './db.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-API-Key, Authorization',
};

/**
 * 요청 헤더의 X-API-Key와 env.API_KEY를 상수시간으로 비교.
 * 둘 다 SHA-256으로 해시해서 길이를 고정시킨 뒤 바이트 단위로 비교하므로,
 * 문자열 길이/내용에 따라 비교 시간이 달라지는 타이밍 사이드채널을 피한다.
 */
async function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

/**
 * 앱 단위 공유 키(API_KEY). 사용자 인증은 세션 토큰이 담당하고, 이 키는 우리 프론트가 아닌 곳에서
 * Worker를 두드리는 봇을 걸러내는 가벼운 1차 관문으로 남겨둔다.
 * env.API_KEY가 설정 안 돼 있으면(로컬 개발 등) 건너뛴다.
 */
async function checkApiKey(request, env) {
  if (!env.API_KEY) return true;
  const provided = request.headers.get('X-API-Key') || '';
  return timingSafeEqual(provided, env.API_KEY);
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function buildGoogleRssUrl(keyword) {
  const q = encodeURIComponent(keyword);
  return `https://news.google.com/rss/search?q=${q}&hl=ko&gl=KR&ceid=KR:ko`;
}

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 아카이브 DB row(snake_case)를 프론트에서 쓰는 article 포맷(camelCase)으로 변환.
 * 주의: embedding은 여기서 JSON.parse하지 않고 원문 문자열 그대로 둔다 — bge-m3 벡터(1024차원)
 * JSON을 매 요청마다 수백~수천 건씩 파싱하는 게 CPU 비용의 대부분을 차지했었다(실측 확인).
 * 실제로 임베딩 기반 클러스터링에 쓰일 때만(parseEmbeddingIfNeeded 참고) 그때 가서 파싱한다.
 * 어차피 클러스터 응답(strip)에서 embedding 필드는 항상 제거되므로 프론트에는 영향 없다.
 */
function archivedRowToArticle(row) {
  return {
    articleId: row.article_id,
    feedId: row.feed_id,
    feedTitle: row.feed_title || '',
    title: row.title,
    link: row.link,
    source: row.source || '',
    category: row.category || '일반',
    pubDate: row.pub_date || '',
    summary: row.summary || '',
    embedding: row.embedding || null, // 아직 JSON 문자열 그대로 (미파싱)
  };
}

/** priorityArticles가 hybrid 클러스터링의 임베딩 상한 이내일 때만, 그 안전한 개수만큼만 파싱한다 */
function parseEmbeddingsIfWithinBudget(priorityArticles) {
  if (priorityArticles.length > HYBRID_EMBEDDING_MAX_N) return; // 어차피 단어겹침 전용으로 처리되어 임베딩 미사용
  for (const a of priorityArticles) {
    if (typeof a.embedding === 'string') {
      try {
        a.embedding = JSON.parse(a.embedding);
      } catch {
        a.embedding = null;
      }
    }
  }
}

const DEFAULT_WINDOW_HOURS = 24 * 2; // 기본 표시 기간: 2일 (Workers 무료 플랜 CPU 10ms 예산 안에서 안정적으로 처리 가능한 기사 수로 맞춤)

/** '보안'/'LG전자' 피드(사용자가 정한 피드 이름 기준) — 임베딩 클러스터링 대상 & 매일 자정(23:59 마감 후) 스크랩/북마크 리셋 대상 */
const PRIORITY_FEED_TITLES = ['보안', 'LG전자'];
// 정기 수집이 이 시간 안에 받은 피드는 앱 요청에서 다시 받지 않는다 (구글 뉴스 RSS는 기사를 보통 몇 시간 늦게 보여 줘서 30분 차이는 거의 없다)
const LIVE_SKIP_AFTER_CRON_MS = 30 * 60 * 1000;

/** 일반 사용자가 스스로 구독할 수 있는 피드 수 상한 (사용자가 늘어도 Cron 수집량이 폭증하지 않게). 어드민 API는 제한 없음 */
const MAX_FEEDS_PER_USER = 50;

/** ?hours= 파라미터 해석. 없으면 기본 2일, 'all'/'0'이면 필터 없음(전체 기간) */
function resolveWindowHours(hoursParam) {
  if (!hoursParam) return DEFAULT_WINDOW_HOURS;
  const normalized = hoursParam.toLowerCase();
  if (normalized === 'all' || normalized === '0') return null;
  const parsed = Number(hoursParam);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_WINDOW_HOURS;
}

// ============================================================
// 인증
// ============================================================

/**
 * POST /api/auth/google
 * body: { credential }  — Google Identity Services가 준 ID 토큰
 * 신규 가입자는 pending 상태로 만들어지고, 세션은 발급되지만 어드민 승인 전까지 /api/auth/me 외에는 403.
 */
async function handleGoogleLogin(request, env) {
  const body = await readJson(request);
  if (!body?.credential) return json({ error: 'CREDENTIAL_REQUIRED' }, 400);

  let claims;
  try {
    claims = await verifyGoogleIdToken(body.credential, env);
  } catch (err) {
    return json({ error: 'INVALID_GOOGLE_TOKEN', detail: String(err?.message || err) }, 401);
  }

  const user = await upsertGoogleUser(env.DB, claims, env);
  const { token, expiresAt } = await createSession(env.DB, user.id);
  return json({ token, expiresAt, user: { ...publicUser(user), permissions: await permissionsFor(env, user) } });
}

// ============================================================
// 기사 목록
// ============================================================

/**
 * 사용자의 구독 피드를 기준으로 실시간 수집+아카이브 병합 후 클러스터링까지 수행하는 공용 코어.
 * GET /api/rss와 GET /api/digest/hot이 이 결과를 공유하고, 상태(읽음/북마크/스크랩) 병합과
 * 최종 응답 포맷은 각 호출부가 맡는다.
 *
 * @param {{feedId?: string|null, category?: string|null, windowHours: number|null, force?: boolean}} options
 * @returns {Promise<{clusters: Array, allArticles: Array, failedFeeds: Array}>}
 */
async function collectUserClusters(env, ctx, user, { feedId, category, windowHours, force = false }) {
  let feeds;
  // 회원은 어드민이 공개한 피드, 어드민은 자기 피드 (src/memberFeeds.js)
  if (feedId) {
    const feed = await getVisibleFeed(env, user, feedId);
    feeds = feed ? [feed] : [];
  } else {
    feeds = await getVisibleFeeds(env, user, category);
  }

  if (feeds.length === 0) {
    return { clusters: [], allArticles: [], failedFeeds: [] };
  }

  // 사용자가 정한 피드 이름/카테고리 (응답에만 입힘 — 아카이브에는 카탈로그 공용 값으로 저장)
  const userFeedMeta = new Map(feeds.map((f) => [f.id, { title: f.title, category: f.category }]));

  // 1) 실시간 RSS 수집 (실패한 피드는 건너뛰고 나머지는 정상 응답). KV 캐시가 RSS 주소 기준이라 사용자 간에 공유된다.
  //    구글 뉴스 피드만 실시간으로 받는다. 매체 자체 RSS(외신 매체·삼성 뉴스룸)는 정기 수집이 NAS로 묶어 받아
  //    아카이브에 저장해 두므로 아래 2)의 아카이브 병합으로 보인다 — 앱 요청마다 매체 수만큼 외부 요청을 쓰면
  //    실행당 50개 한도를 넘기 때문.
  //    정기 수집이 30분 안에 받아 둔 피드는 아카이브에 이미 있으니 다시 받지 않는다(새로고침 force는 예외).
  //    예전엔 수집이 KV 캐시를 매번 써서 15분 안이면 캐시로 응답했는데, KV 쓰기 한도(하루 1,000번) 때문에 바꿨다 (2026-12-08).
  const recentMs = Date.now() - LIVE_SKIP_AFTER_CRON_MS;
  const liveFeeds = feeds.filter(
    (feed) => isGoogleNewsFeed(feed) && (force || !(feed.last_fetch_ok && Number(feed.last_fetch_at) >= recentMs))
  );
  const settledResults = await fetchGoogleFeeds(
    liveFeeds.map((feed) => ({ id: feed.id, rss_url: feed.rss_url, title: feed.catalog_title, category: feed.catalog_category })),
    env,
    { force }
  );

  const failedFeeds = [];
  let freshArticles = [];
  settledResults.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      freshArticles = freshArticles.concat(result.value);
    } else {
      failedFeeds.push({ feedId: liveFeeds[idx].id, title: liveFeeds[idx].title, error: String(result.reason) });
    }
  });

  // article_id 부여 (아카이브 저장 및 이후 상태 매핑에 필요)
  freshArticles = await Promise.all(
    freshArticles.map(async (a) => ({ ...a, articleId: await hashArticleId(a.link) }))
  );

  // 2) 아카이브에서 같은 피드들의 과거 기사 조회 후 병합 (최신 실시간 데이터가 우선, 임베딩은 있으면 이어받음)
  // 기간 필터와 같은 기준(windowHours)으로 DB 단에서부터 걸러서, 화면에 안 쓰일 기간 밖 기사까지
  // 매번 통째로 읽어와 처리하는 낭비를 없앤다(아카이브가 쌓일수록 CPU 제한을 넘기는 주요 원인이었다).
  const archiveSinceEpoch = windowHours !== null ? Date.now() - windowHours * 60 * 60 * 1000 : null;
  const archivedRows = await getArchivedArticles(
    env.DB,
    feeds.map((f) => f.id),
    archiveSinceEpoch
  );
  const archivedMap = new Map(archivedRows.map((row) => [row.article_id, archivedRowToArticle(row)]));

  // 실시간으로 새로 받아온 기사는 기존 아카이브에 임베딩이 캐시되어 있으면 그대로 이어받음
  freshArticles = freshArticles.map((a) => ({
    ...a,
    embedding: archivedMap.get(a.articleId)?.embedding ?? null,
  }));

  // 중국어 기사 제목은 번역해서 보여 주고 아카이브에도 번역 제목으로 저장 (2026-12-07 사용자 요청). 실패해도 원제로 보임
  try {
    // 화면 요청에선 새로 번역하지 않고 저장된 번역만 붙인다(번역은 매시 수집 때 — 앱 진입이 몇 초씩 늦어지던 원인, 2026-12-07)
    await applyChineseTitleTranslations(env, [...freshArticles, ...archivedMap.values()], { maxNew: 0 });
  } catch (err) {
    console.log('[rss] 중국어 제목 번역 실패(무시):', String(err?.message || err));
  }

  // 아카이브 반영은 응답을 기다리지 않고 백그라운드로 처리 (실패해도 응답에는 영향 없음)
  // 시간창 필터와 무관하게 이번에 새로 수집한 기사는 전부 저장 — "전체 기간" 검색의 완전성을 위해
  if (freshArticles.length > 0) {
    ctx.waitUntil(upsertArchivedArticles(env.DB, freshArticles).catch(() => {}));
  }

  const merged = new Map(archivedMap);
  for (const a of freshArticles) merged.set(a.articleId, a);

  // 이 사용자의 피드 이름/카테고리로 표시
  let allArticles = [...merged.values()].map((a) => {
    const meta = userFeedMeta.get(a.feedId);
    return meta ? { ...a, feedTitle: meta.title, category: meta.category || '일반' } : a;
  });

  // 3) 기간 필터 (?hours=all 이면 전체) — 화면에 표시할 대상만 추림
  if (windowHours !== null) {
    const cutoff = Date.now() - windowHours * 60 * 60 * 1000;
    allArticles = allArticles.filter((a) => {
      const t = new Date(a.pubDate).getTime();
      return !Number.isNaN(t) && t >= cutoff;
    });
  }

  // 4) '보안'/'LG전자' 피드 기사만 임베딩 기반(의미 유사) 클러스터링 대상으로 삼는다.
  //    나머지는 기존 단어겹침 방식 사용.
  //    주의: 임베딩 계산(Workers AI 호출)은 여기서 실시간으로 하지 않는다 — Workers 무료 플랜의
  //    CPU 10ms 제한을 넘겨서 요청 자체가 503(Exceeded CPU Limit)으로 죽는 문제가 있었다.
  //    대신 3시간마다(오전 7~10시는 30분마다) 도는 Cron(runScheduledArchive)이 백그라운드에서
  //    미리 계산해 아카이브에 저장해두고, 여기서는 그 캐시된 값만 이어받는다. 그래서 방금 수집된
  //    기사는 다음 Cron 주기까지 임베딩이 없을 수 있고, 그동안은 단어겹침 신호만으로 클러스터링된다.
  const priorityArticles = allArticles.filter((a) => PRIORITY_FEED_TITLES.includes(a.feedTitle));
  const otherArticles = allArticles.filter((a) => !PRIORITY_FEED_TITLES.includes(a.feedTitle));

  // 클러스터링: 보안/LG전자는 임베딩 기반(의미 유사), 나머지는 단어겹침 기반(AI 호출 없음) — 결과를 합쳐서 반환
  priorityArticles.sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());
  otherArticles.sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());

  parseEmbeddingsIfWithinBudget(priorityArticles);
  const priorityClusters = groupArticlesHybrid(priorityArticles);
  const otherClusters = groupArticles(otherArticles);

  const clusters = [...priorityClusters, ...otherClusters].sort(
    (a, b) => new Date(b.primaryArticle.pubDate).getTime() - new Date(a.primaryArticle.pubDate).getTime()
  );

  return { clusters, allArticles, failedFeeds };
}

/**
 * GET /api/rss?feedId=1  또는  ?category=AI%2F보안  (둘 다 없으면 이 사용자의 전체 구독 피드)
 * ?force=true 로 캐시 무시하고 강제 새로고침
 * ?hours=48(기본, 2일) | 숫자 | 'all'(전체 기간)
 *
 * 실시간 RSS 수집 결과 + 아카이브(Cron/이전 수집분)를 병합해서 응답한다.
 * 수집·아카이브는 사용자 공용이고, 피드 이름/카테고리와 읽음·북마크·스크랩 상태만 사용자별로 입힌다.
 */
async function handleGetRss(request, env, ctx, user) {
  const url = new URL(request.url);
  const feedId = url.searchParams.get('feedId');
  const category = url.searchParams.get('category');
  const hoursParam = url.searchParams.get('hours');
  const force = url.searchParams.get('force') === 'true';
  const windowHours = resolveWindowHours(hoursParam);

  const { clusters, allArticles, failedFeeds } = await collectUserClusters(env, ctx, user, {
    feedId,
    category,
    windowHours,
    force,
  });

  if (clusters.length === 0 && allArticles.length === 0) {
    return json({ clusters: [], totalArticles: 0, fetchedAt: new Date().toISOString() });
  }

  // read/bookmark/pick 상태 매핑 (articleId는 이미 부여되어 있음)
  const allIds = clusters.flatMap((c) => [
    c.primaryArticle.articleId,
    ...c.relatedArticles.map((r) => r.articleId),
  ]);
  const statusMap = await getStatusMap(env.DB, user.id, allIds);

  const withStatus = clusters.map((cluster) => {
    const applyStatus = (article) => {
      const status = statusMap.get(article.articleId);
      return {
        ...article,
        isRead: !!status?.is_read,
        isBookmarked: !!status?.is_bookmarked,
        isPicked: !!status?.is_picked,
        pubDateDisplay: formatKstDisplay(article.pubDate),
      };
    };
    const primaryArticle = applyStatus(cluster.primaryArticle);
    const relatedArticles = cluster.relatedArticles.map(applyStatus);

    // 유사 기사 그룹핑은 매 요청마다 다시 계산되므로, 대표 기사가 바뀌어도
    // 그룹 안에 이미 읽은 기사가 하나라도 있으면 전체를 "읽음"으로 취급한다.
    // (안 그러면 이미 읽은 소식인데 새 기사와 묶이면서 다시 "안읽음"으로 보이는 문제가 생김)
    const anyRead = primaryArticle.isRead || relatedArticles.some((a) => a.isRead);
    const finalPrimary = anyRead ? { ...primaryArticle, isRead: true } : primaryArticle;
    const finalRelated = anyRead
      ? relatedArticles.map((a) => ({ ...a, isRead: true }))
      : relatedArticles;

    return {
      ...cluster,
      primaryArticle: finalPrimary,
      relatedArticles: finalRelated,
    };
  });

  return json({
    clusters: withStatus,
    totalArticles: allArticles.length,
    fetchedAt: new Date().toISOString(),
    ...(failedFeeds.length > 0 ? { failedFeeds } : {}),
  });
}

const DEFAULT_DIGEST_WINDOW_HOURS = 12;
const DEFAULT_DIGEST_TOP_N = 1;

/**
 * GET /api/digest/hot?hours=12&topN=1
 * 경영진 보고용: 지정 시간(기본 12시간) 이내 기사를 주제(카테고리)별로 묶고, 그중 가장 "핫한"
 * (= 여러 매체가 동시에 다룬) 클러스터를 topN개씩 뽑아 반환한다. 카테고리 자체는 그 안의 1위
 * 클러스터 핫함 점수가 높은 순으로 정렬한다. 점수 산정 기준은 grouping.js의 scoreClusterHotness 참고
 * (보도 범위 > 언론사 신뢰도 > 최신성 순으로 비중을 둠).
 */
async function handleGetHotDigest(request, env, ctx, user) {
  const url = new URL(request.url);
  const parsedHours = Number(url.searchParams.get('hours'));
  const windowHours = Number.isFinite(parsedHours) && parsedHours > 0 ? parsedHours : DEFAULT_DIGEST_WINDOW_HOURS;
  const parsedTopN = Number(url.searchParams.get('topN'));
  const topN = Number.isFinite(parsedTopN) && parsedTopN > 0 ? Math.floor(parsedTopN) : DEFAULT_DIGEST_TOP_N;

  const { clusters, failedFeeds } = await collectUserClusters(env, ctx, user, {
    feedId: null,
    category: null,
    windowHours,
    force: false,
  });

  const allIds = clusters.flatMap((c) => [c.primaryArticle.articleId, ...c.relatedArticles.map((r) => r.articleId)]);
  const statusMap = await getStatusMap(env.DB, user.id, allIds);
  const applyStatus = (article) => {
    const status = statusMap.get(article.articleId);
    return {
      ...article,
      isRead: !!status?.is_read,
      isBookmarked: !!status?.is_bookmarked,
      isPicked: !!status?.is_picked,
      pubDateDisplay: formatKstDisplay(article.pubDate),
    };
  };

  const byCategory = new Map();
  for (const cluster of clusters) {
    const cat = cluster.primaryArticle.category || '일반';
    if (!byCategory.has(cat)) byCategory.set(cat, []);
    byCategory.get(cat).push(cluster);
  }

  const topics = [...byCategory.entries()]
    .map(([category, categoryClusters]) => {
      const ranked = categoryClusters
        .map((cluster) => ({ cluster, hotness: scoreClusterHotness(cluster, { recencyWindowHours: windowHours }) }))
        .sort((a, b) => b.hotness - a.hotness)
        .slice(0, topN);

      const topClusters = ranked.map(({ cluster, hotness }) => ({
        ...cluster,
        primaryArticle: { ...applyStatus(cluster.primaryArticle), hotness: Math.round(hotness * 100) / 100 },
        relatedArticles: cluster.relatedArticles.map(applyStatus),
      }));

      return { category, topHotness: ranked[0]?.hotness ?? 0, clusters: topClusters };
    })
    .sort((a, b) => b.topHotness - a.topHotness)
    .map(({ category, clusters: topClusters }) => ({ category, clusters: topClusters }));

  return json({
    windowHours,
    topics,
    fetchedAt: new Date().toISOString(),
    ...(failedFeeds.length > 0 ? { failedFeeds } : {}),
  });
}

// ============================================================
// 피드 구독 (사용자 본인 + 어드민이 대신 관리할 때 공용)
// ============================================================

/**
 * 피드 등록 body 검증 → 정규화된 값 또는 { error }
 * body: { type: 'GOOGLE_KEYWORD'|'MEDIA_PRESET'|'CUSTOM', title, keyword?, rssUrl?, category? }
 */
function parseFeedPayload(body) {
  const { type, title, keyword, rssUrl, category } = body || {};
  if (!type || !title) return { error: 'MISSING_REQUIRED_FIELDS', required: ['type', 'title'] };

  let finalRssUrl = rssUrl;
  if (type === 'GOOGLE_KEYWORD') {
    if (!keyword) return { error: 'KEYWORD_REQUIRED_FOR_GOOGLE_KEYWORD' };
    finalRssUrl = buildGoogleRssUrl(keyword);
  }
  if (!finalRssUrl) return { error: 'RSS_URL_REQUIRED' };
  if (!isHttpUrl(finalRssUrl)) return { error: 'INVALID_RSS_URL' };

  return { type, title: String(title).trim(), keyword: keyword ?? null, rssUrl: finalRssUrl, category: category || '일반' };
}

async function createFeedForUser(env, userId, body, { enforceLimit }) {
  const payload = parseFeedPayload(body);
  if (payload.error) return json(payload, 400);

  if (enforceLimit) {
    const count = (await getUserFeeds(env.DB, userId)).length;
    if (count >= MAX_FEEDS_PER_USER) return json({ error: 'FEED_LIMIT_REACHED', limit: MAX_FEEDS_PER_USER }, 400);
  }

  try {
    const feed = await subscribeUserToFeed(env.DB, userId, payload);
    return json(feed, 201);
  } catch (err) {
    if (err instanceof FeedConflictError) return json({ error: 'ALREADY_SUBSCRIBED' }, 409);
    throw err;
  }
}

/** PATCH 피드 body: { title?, category?, rssUrl?, keyword? } — 이 사용자의 구독만 바뀐다 */
async function patchFeedForUser(request, env, userId, feedId) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);
  if (body.rssUrl !== undefined && !isHttpUrl(body.rssUrl)) return json({ error: 'INVALID_RSS_URL' }, 400);

  try {
    const updated = await updateUserFeed(env.DB, userId, feedId, body);
    if (!updated) return json({ error: 'FEED_NOT_FOUND' }, 404);
    return json(updated);
  } catch (err) {
    if (err instanceof FeedConflictError) return json({ error: 'ALREADY_SUBSCRIBED' }, 409);
    throw err;
  }
}

async function deleteFeedForUser(env, userId, feedId) {
  const deleted = await unsubscribeUserFeed(env.DB, userId, feedId);
  if (!deleted) return json({ error: 'FEED_NOT_FOUND' }, 404);
  return json({ id: Number(feedId), deleted: true });
}

// ============================================================
// 기사 상태 / 스크랩
// ============================================================

/**
 * PATCH /api/articles/status
 * body: { articleId?: string, link?: string, isRead?: boolean, isBookmarked?: boolean }
 * articleId 대신 link를 주면 서버에서 해시하여 사용 가능.
 */
async function handlePatchStatus(request, env, user) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  const { articleId, link, isRead, isBookmarked } = body;

  if (!articleId && !link) {
    return json({ error: 'ARTICLE_ID_OR_LINK_REQUIRED' }, 400);
  }
  if (isRead === undefined && isBookmarked === undefined) {
    return json({ error: 'NO_STATUS_FIELD_PROVIDED' }, 400);
  }

  const id = articleId || (await hashArticleId(link));
  const result = await upsertArticleStatus(env.DB, user.id, id, { isRead, isBookmarked });
  return json(result);
}

/**
 * PATCH /api/articles/status/bulk
 * body: { articleIds: string[], isRead?: boolean, isBookmarked?: boolean }
 * 전체 선택 → 읽음/읽지 않음 일괄 처리용.
 */
async function handleBulkPatchStatus(request, env, user) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  const { articleIds, isRead, isBookmarked } = body;

  if (!Array.isArray(articleIds) || articleIds.length === 0) {
    return json({ error: 'ARTICLE_IDS_REQUIRED' }, 400);
  }
  if (isRead === undefined && isBookmarked === undefined) {
    return json({ error: 'NO_STATUS_FIELD_PROVIDED' }, 400);
  }

  const result = await bulkUpsertArticleStatus(env.DB, user.id, articleIds, { isRead, isBookmarked });
  return json(result);
}

const PERIOD_HOURS = { today: 24, week: 24 * 7, month: 24 * 31 };

/**
 * POST /api/picks
 * body: { articleId, title, link, source?, category?, pubDate }
 * Today News에 담기 (RSS가 사라져도 남도록 스냅샷 저장)
 */
async function handleAddPick(request, env, user) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  const { articleId, title, link } = body;
  if (!articleId || !title || !link) {
    return json({ error: 'MISSING_REQUIRED_FIELDS', required: ['articleId', 'title', 'link'] }, 400);
  }

  // 구글 뉴스 리다이렉트 링크면 원본 기사 URL로 디코딩 시도 (실패해도 조용히 원본 링크 유지)
  // 외신 제목은 한국어로 번역해서 저장 (메시지로 복사할 때 번역 제목이 나가도록). 링크 디코딩과 동시에 진행
  // NAS 릴레이는 원문 주소와 기사 설명을 함께 준다. 실패하면(구글 링크가 아닌 경우 포함) 기존 디코더로
  const [decoded, storedTitle] = await Promise.all([
    decodeGoogleNewsViaNasWithSummary(link, env),
    translateTitleIfForeign(env.AI, title),
  ]);
  const resolvedLink = decoded?.url || (await decodeGoogleNewsUrl(link, env));

  const result = await addPick(env.DB, user.id, { ...body, title: storedTitle, link: resolvedLink });
  await rememberOriginalLink(env, {
    articleId,
    feedLink: link,
    originalLink: resolvedLink,
    summary: summaryUnlessTitle(decoded?.summary || '', title),
  });
  // 앱이 새로 불러오지 않고도 짧은 링크로 복사할 수 있게 저장된 값과 짧은 ID를 돌려준다
  const shortId = (await shortIdsFor(env, [{ articleId, link: resolvedLink }])).get(articleId) || null;
  return json({ ...result, title: storedTitle, link: resolvedLink, short_id: shortId }, 201);
}

/** DELETE /api/picks/:articleId */
async function handleRemovePick(env, user, articleId) {
  const result = await removePick(env.DB, user.id, articleId);
  return json(result);
}

/**
 * PATCH /api/picks/reorder
 * body: { articleIds: string[] }  — 원하는 순서 그대로 (0번이 맨 앞)
 */
async function handleReorderPicks(request, env, user) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  const { articleIds } = body;
  if (!Array.isArray(articleIds) || articleIds.length === 0) {
    return json({ error: 'ARTICLE_IDS_REQUIRED' }, 400);
  }

  const orderedItems = articleIds.map((articleId, index) => ({ articleId, sortOrder: index }));
  const result = await updatePickOrder(env.DB, user.id, orderedItems);
  return json(result);
}

// 번역 기능이 생기기 전(2026-12-06)에 스크랩한 외신 제목은 조회할 때 조금씩(한 번에 최대 이만큼) 번역해 DB에 바꿔 둔다
const TRANSLATE_BACKFILL_PER_REQUEST = 8;

async function translateForeignPickTitles(env, userId, picks) {
  if (!env.AI) return;
  const targets = picks.filter((p) => isForeignTitle(p.title)).slice(0, TRANSLATE_BACKFILL_PER_REQUEST);
  if (!targets.length) return;
  const translated = await Promise.all(targets.map((p) => translateTitleIfForeign(env.AI, p.title)));
  const stmts = [];
  targets.forEach((p, i) => {
    if (translated[i] === p.title) return;
    p.title = translated[i];
    stmts.push(
      env.DB.prepare('UPDATE picked_articles SET title = ? WHERE user_id = ? AND article_id = ?').bind(translated[i], userId, p.article_id)
    );
  });
  if (stmts.length) await env.DB.batch(stmts);
}

/** GET /api/picks?period=today|week|month  (기본: 전체) */
async function handleGetPicks(request, env, user) {
  const url = new URL(request.url);
  const period = url.searchParams.get('period');

  let sinceIso = null;
  if (period && PERIOD_HOURS[period]) {
    sinceIso = new Date(Date.now() - PERIOD_HOURS[period] * 60 * 60 * 1000).toISOString();
  }

  // link 디코딩은 스크랩 시점(handleAddPick)에 이미 끝난 상태 — 조회할 때마다 다시 시도하면
  // (구글의 비공식 batchexecute API가 실패할 경우) 기사 하나당 최대 10번까지 순차 재시도가 붙어서
  // Today/주간/월간 조회 자체가 몇십 초씩 걸리는 문제가 있었다(실측 확인).
  const picks = await getPicks(env.DB, user.id, sinceIso);
  await translateForeignPickTitles(env, user.id, picks);
  // 메시지 복사용 짧은 링크 ID (보관 기사와 링크가 일치하는 것만, 2026-12-09)
  const shortIds = await shortIdsFor(env, picks.map((p) => ({ articleId: p.article_id, link: p.link })));
  const picksWithDisplay = picks.map((p) => ({
    ...p,
    pub_date_display: formatKstDisplay(p.pub_date),
    short_id: shortIds.get(p.article_id) || null,
  }));
  return json({ picks: picksWithDisplay });
}

// ============================================================
// 어드민
// ============================================================

const USER_STATUSES = new Set(['pending', 'active', 'suspended']);
const USER_ROLES = new Set(['user', 'admin']);

/** PATCH /api/admin/users/:id  body: { status?, role? } */
async function handleAdminPatchUser(request, env, admin, userId) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  const { status, role } = body;
  if (status !== undefined && !USER_STATUSES.has(status)) return json({ error: 'INVALID_STATUS' }, 400);
  if (role !== undefined && !USER_ROLES.has(role)) return json({ error: 'INVALID_ROLE' }, 400);
  // 실수로 자기 자신을 정지/강등해서 어드민이 아무도 없게 되는 것 방지
  if (Number(userId) === admin.id) return json({ error: 'CANNOT_MODIFY_SELF' }, 400);

  const updated = await updateUserByAdmin(env.DB, userId, { status, role });
  if (!updated) return json({ error: 'USER_NOT_FOUND' }, 404);
  if (updated.status === 'suspended') await deleteAllSessionsForUser(env.DB, updated.id);
  return json({ user: publicUser(updated) });
}

/** POST /api/admin/feeds/:id/assign  body: { userIds: number[] } 또는 { allActive: true } */
async function handleAdminAssignFeed(request, env, feedId) {
  const body = await readJson(request);
  if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);

  let userIds = Array.isArray(body.userIds) ? body.userIds : [];
  if (body.allActive) {
    userIds = (await listUsersWithStats(env.DB)).filter((u) => u.status === 'active').map((u) => u.id);
  }
  if (userIds.length === 0) return json({ error: 'USER_IDS_REQUIRED' }, 400);

  const result = await assignFeedToUsers(env.DB, feedId, userIds);
  if (!result) return json({ error: 'FEED_NOT_FOUND' }, 404);
  return json(result);
}

/** /api/admin/* 라우팅 (호출 전에 어드민 권한 확인됨) */
/** 현재 속보 + 대표 기사의 짧은 링크 ID (보관 기사와 링크가 일치할 때만) */
async function getBreakingWithShortId(env) {
  const breaking = await getBreaking(env);
  const rep = breaking?.representative;
  if (!rep) return breaking;
  const articleId = rep.articleId || (rep.link === breaking.link ? breaking.articleId : null);
  const shortId = articleId ? (await shortIdsFor(env, [{ articleId, link: rep.link }])).get(articleId) : null;
  return { ...breaking, representative: { ...rep, shortId: shortId || null } };
}

/** 회원용 Today 대시보드: 어드민과 같은 시트 내용이지만 전략 인사이트는 빼고, 내 스크랩 자동 담기·강제 새로고침은 없다 */
async function handleMemberTodayDashboard(env, ctx, perms) {
  try {
    const data = await getTodayDashboard(env, { force: false, ctx });
    return json({ ...(perms.insights ? data : stripInsights(data)), breaking: perms.breakingPush ? await getBreakingWithShortId(env).catch(() => null) : null });
  } catch (err) {
    if (err instanceof CeoReportError) {
      return json({ error: err.code, detail: err.message }, err.code === 'CEO_REPORT_NOT_CONFIGURED' ? 503 : 502);
    }
    throw err;
  }
}

async function routeAdmin(request, env, ctx, admin, pathname) {
  const method = request.method;

  // 07시 시트 내보내기를 지금 바로 한 번 실행 (Apps Script 연결 확인용) — 지난 24시간 수집분
  if (pathname === '/api/admin/export-sheet' && method === 'POST') {
    return json(await sendDailyExport(env));
  }
  // 시스템 현황 대시보드 (Vercel·Worker·D1·KV·NAS 상태, 무료 한도 사용량, 에러) — src/systemStatus.js
  // 흐름 고장 점검 미리보기 (푸시·KV 쓰기 없음). ?rounds=true면 회차 확인 시간이 아니어도 시트를 읽어 본다
  if (pathname === '/api/admin/pipeline-watch' && method === 'GET') {
    const rounds = new URL(request.url).searchParams.get('rounds') === 'true';
    return json(await previewPipeline(env, { forceRounds: rounds, getDashboard: (e) => getTodayDashboard(e, { ctx }) }));
  }
  if (pathname === '/api/admin/system-status' && method === 'GET') {
    return json(await getSystemStatus(env, { force: new URL(request.url).searchParams.get('force') === 'true' }));
  }
  // CEO Report 화면: 구글 시트 "CEO 보고" 탭 (최근 days개 보고일, 기본 7)
  if (pathname === '/api/admin/ceo-report' && method === 'GET') {
    const url = new URL(request.url);
    try {
      return json(
        await getCeoReport(env, { days: url.searchParams.get('days'), force: url.searchParams.get('force') === 'true' })
      );
    } catch (err) {
      if (err instanceof CeoReportError) {
        return json({ error: err.code, detail: err.message }, err.code === 'CEO_REPORT_NOT_CONFIGURED' ? 503 : 502);
      }
      throw err;
    }
  }
  // 이벤트 레이더 (src/eventRadar.js): 일정표·이벤트별 기사 분석·새 일정 신호·일정 추가/수정
  if (pathname === '/api/admin/events' && method === 'GET') {
    return json(await getEventList(env, admin.id));
  }
  if (pathname === '/api/admin/events/signals' && method === 'GET') {
    return json(await getScheduleSignals(env, admin.id));
  }
  const eventMatch = pathname.match(/^\/api\/admin\/events\/([a-z0-9-]+)$/);
  if (eventMatch && method === 'GET') {
    const detail = await getEventDetail(env, admin.id, eventMatch[1]);
    return detail ? json(detail) : json({ error: 'EVENT_NOT_FOUND' }, 404);
  }
  if ((pathname === '/api/admin/events' && method === 'POST') || (eventMatch && method === 'PATCH')) {
    const body = await readJson(request);
    if (!body) return json({ error: 'INVALID_JSON_BODY' }, 400);
    try {
      const saved = eventMatch ? await updateEvent(env, eventMatch[1], body) : await addEvent(env, body);
      return saved ? json({ event: saved }, eventMatch ? 200 : 201) : json({ error: 'EVENT_NOT_FOUND' }, 404);
    } catch (err) {
      if (err instanceof EventInputError) return json({ error: err.message }, 400);
      throw err;
    }
  }
  // 짧은 링크 클릭 수 (기사별, 사람/봇 구분): ?days=7&limit=50
  if (pathname === '/api/admin/short-link-stats' && method === 'GET') {
    const url = new URL(request.url);
    return json(await getClickStats(env, { days: url.searchParams.get('days'), limit: url.searchParams.get('limit') }));
  }
  // Today News 대시보드: 구글 시트 "Today 대시보드" 탭의 가장 최근 회차 (하루 3번 Claude 예약 작업이 채움)
  if (pathname === '/api/admin/today-dashboard' && method === 'GET') {
    const url = new URL(request.url);
    try {
      const data = await getTodayDashboard(env, { force: url.searchParams.get('force') === 'true', ctx });
      // 아직 넣지 않은 오늘 회차의 Top 10을 이 어드민의 내 스크랩 맨 위에 쌓는다 (그날 첫 회차부터 새로 시작). 실패해도 대시보드는 보여 준다.
      let autoPick;
      try {
        autoPick = await syncTodayTopPicks(env, admin.id, data.runs);
      } catch (err) {
        autoPick = { error: String(err?.message || err) };
      }
      return json({ ...data, autoPick, breaking: await getBreakingWithShortId(env).catch(() => null) });
    } catch (err) {
      if (err instanceof CeoReportError) {
        return json({ error: err.code, detail: err.message }, err.code === 'CEO_REPORT_NOT_CONFIGURED' ? 503 : 502);
      }
      throw err;
    }
  }
  // 긴급 속보 카드 (앱이 열려 있는 동안 몇 분마다 확인) + 푸시 알림 구독
  // 회원 공개 피드 설정: PUT /api/admin/member-feeds/:feedId { visible: true|false }
  const memberFeedMatch = pathname.match(/^\/api\/admin\/member-feeds\/(\d+)$/);
  if (memberFeedMatch && method === 'PUT') {
    const body = await readJson(request);
    return json(await setMemberVisible(env, memberFeedMatch[1], body?.visible !== false));
  }
  // 회원 기능 권한 설정 (체크박스): GET → { permissions, defs }, PUT { feeds?, copyTop?, breakingPush?, scraps? }
  if (pathname === '/api/admin/member-permissions' && method === 'GET') {
    return json({ permissions: await getMemberPermissions(env), defs: PERMISSION_DEFS });
  }
  if (pathname === '/api/admin/member-permissions' && method === 'PUT') {
    const body = await readJson(request);
    if (!body || typeof body !== 'object') return json({ error: 'INVALID_JSON_BODY' }, 400);
    return json({ permissions: await setMemberPermissions(env, body), defs: PERMISSION_DEFS });
  }
  if (pathname === '/api/admin/breaking' && method === 'GET') {
    return json({ breaking: await getBreakingWithShortId(env), vapidPublicKey: env.VAPID_PUBLIC_KEY || null });
  }
  if (pathname === '/api/admin/push/subscribe' && method === 'POST') {
    const body = await readJson(request);
    const r = await addSubscription(env, admin.id, body?.subscription, request.headers.get('User-Agent') || '', 'admin');
    return json(r, r.ok ? 200 : 400);
  }
  if (pathname === '/api/admin/push/unsubscribe' && method === 'POST') {
    const body = await readJson(request);
    return json(await removeSubscription(env, admin.id, String(body?.endpoint || '')));
  }
  if (pathname === '/api/admin/push/test' && method === 'POST') {
    return json(
      await sendPushToAll(
        env,
        { title: 'JD Times 알림 테스트', body: '긴급 속보가 감지되면 이렇게 알려 드립니다.', url: '/', tag: 'jd-times-test' },
        { userId: admin.id }
      )
    );
  }
  // 사내 메신저 웹훅 시험 전송 (어드민): 한 줄만 보낸다
  if (pathname === '/api/admin/messenger/test' && method === 'POST') {
    if (!env.MESSENGER_WEBHOOK_URL) return json({ error: 'MESSENGER_NOT_CONFIGURED' }, 503);
    return json(await postToMessenger(env, 'JD Times 테스트 — 꼭 볼 기사가 하루 3번 이 대화방으로 전달됩니다.'));
  }
  // 고른 회차(07:00·12:30·16:30)의 꼭 볼 기사를 지금 메신저로 보낸다 (시험·다시 보내기): { slot, date? }
  if (pathname === '/api/admin/messenger/send-run' && method === 'POST') {
    const body = await readJson(request);
    const r = await sendSlotToMessenger(env, { slot: body?.slot, date: body?.date, getDashboard: (e) => getTodayDashboard(e, { ctx }) });
    const status = r.error === 'MESSENGER_NOT_CONFIGURED' ? 503 : r.error === 'INVALID_SLOT' ? 400 : r.error === 'RUN_NOT_FOUND' ? 404 : 200;
    return json(r, status);
  }
  if (pathname === '/api/admin/stats' && method === 'GET') {
    return json(await getAdminStats(env.DB));
  }
  if (pathname === '/api/admin/users' && method === 'GET') {
    return json({ users: await listUsersWithStats(env.DB) });
  }

  const userMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userMatch && method === 'PATCH') {
    return handleAdminPatchUser(request, env, admin, userMatch[1]);
  }

  // 특정 사용자의 구독 피드를 어드민이 대신 관리
  const userFeedsMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/feeds$/);
  if (userFeedsMatch) {
    const userId = Number(userFeedsMatch[1]);
    if (!(await getUserById(env.DB, userId))) return json({ error: 'USER_NOT_FOUND' }, 404);
    if (method === 'GET') return json({ feeds: await getUserFeeds(env.DB, userId) });
    if (method === 'POST') return createFeedForUser(env, userId, await readJson(request), { enforceLimit: false });
  }
  const userFeedMatch = pathname.match(/^\/api\/admin\/users\/(\d+)\/feeds\/(\d+)$/);
  if (userFeedMatch) {
    const [, userId, feedId] = userFeedMatch;
    if (method === 'PATCH') return patchFeedForUser(request, env, Number(userId), feedId);
    if (method === 'DELETE') return deleteFeedForUser(env, Number(userId), feedId);
  }

  if (pathname === '/api/admin/feeds' && method === 'GET') {
    return json({ feeds: await listFeedCatalog(env.DB) });
  }
  const assignMatch = pathname.match(/^\/api\/admin\/feeds\/(\d+)\/assign$/);
  if (assignMatch && method === 'POST') {
    return handleAdminAssignFeed(request, env, assignMatch[1]);
  }
  const feedMatch = pathname.match(/^\/api\/admin\/feeds\/(\d+)$/);
  if (feedMatch && method === 'DELETE') {
    const deleted = await deleteFeedCompletely(env.DB, feedMatch[1]);
    if (!deleted) return json({ error: 'FEED_NOT_FOUND' }, 404);
    return json({ id: Number(feedMatch[1]), deleted: true });
  }

  return json({ error: 'NOT_FOUND' }, 404);
}

// ============================================================
// Cron
// ============================================================

/** Cron 트리거: 구독자가 있는 모든 피드를 강제 수집해서 아카이브에 반영 (사람이 앱을 안 열어도 실행됨) */
async function runScheduledArchive(env, { writeCache = false, exportAfter = false } = {}) {
  const fetchesBefore = getFetchCount();
  // 이벤트 자동 피드를 일정에 맞춰 만들거나 검색어를 바꾼다. 실패해도 보통 수집은 계속한다
  let activeEventFeedIds = new Set();
  try {
    const r = await syncEventFeeds(env, await getFeedOwnerId(env.DB));
    activeEventFeedIds = r.activeFeedIds;
    if (r.created.length || r.updated.length) console.log('[cron] 이벤트 피드:', JSON.stringify({ created: r.created, updated: r.updated }));
  } catch (err) {
    console.log('[cron] 이벤트 피드 갱신 실패(무시):', String(err?.message || err));
  }
  // 기간이 지난 이벤트 피드는 수집하지 않는다 (구독·기사는 그대로 둠)
  const feeds = (await getSubscribedFeeds(env.DB)).filter((f) => f.type !== 'EVENT' || activeEventFeedIds.has(f.id));
  if (feeds.length === 0) return;

  // 구글 뉴스 피드는 NAS 릴레이 /rss-google-batch로, 매체 자체 RSS(외신 매체·삼성 뉴스룸)는 NAS 릴레이 /rss-batch로 묶어서 받는다.
  // 매체 피드는 일괄 수집이 실패해도 하나씩 다시 받지 않는다 — 실행당 외부 요청 50개 한도를 넘기므로, 다음 실행에 맡긴다.
  const googleFeeds = feeds.filter((feed) => isGoogleNewsFeed(feed));
  const outletFeeds = feeds.filter((feed) => !isGoogleNewsFeed(feed));
  const [settled, outletResults] = await Promise.all([
    fetchGoogleFeeds(googleFeeds, env, { force: true, writeCache }), // force=true: 캐시 무시하고 매번 새로 수집 (KV 저장은 하루 4번)
    outletFeeds.length ? fetchOutletFeedsViaNas(outletFeeds, env) : new Map(),
  ]);

  let all = [];
  const fetchResults = [];
  settled.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      all = all.concat(result.value);
      fetchResults.push({ feedId: googleFeeds[idx].id, ok: true, count: result.value.length });
    } else {
      fetchResults.push({ feedId: googleFeeds[idx].id, ok: false, error: String(result.reason) });
    }
  });
  for (const feed of outletFeeds) {
    const r = outletResults.get(feed.id);
    if (r?.ok) {
      all = all.concat(r.items);
      fetchResults.push({ feedId: feed.id, ok: true, count: r.items.length });
    } else {
      fetchResults.push({ feedId: feed.id, ok: false, error: r?.error || 'NO_RESULT' });
    }
  }
  if (outletFeeds.length) {
    const okCount = outletFeeds.filter((f) => outletResults.get(f.id)?.ok).length;
    console.log('[cron] 매체 RSS 일괄 수집:', okCount, '/', outletFeeds.length);
  }

  const withIds = await Promise.all(
    all.map(async (a) => ({ ...a, articleId: await hashArticleId(a.link) }))
  );

  // '보안'/'LG전자'로 구독된 피드 기사는 임베딩까지 미리 계산해서 저장해둔다.
  // (Cron은 사용자 요청을 기다리게 하지 않으니, 실시간 요청에서 못 다 채운 나머지를 여기서 채운다.
  //  실시간 응답이 임베딩 계산 때문에 느려지거나 타임아웃 나는 걸 막기 위한 구조.)
  const priorityFeedIds = await getPriorityFeedIds(env.DB, PRIORITY_FEED_TITLES);
  // 이미 아카이브에 있는 기사 — 임베딩이 있으면 다시 계산하지 않고, 바뀐 게 없으면 다시 쓰지 않는다 (2026-12-08 D1 한도)
  const archived = await getArchivedState(env.DB, withIds.map((a) => a.articleId));
  const priorityItems = withIds.filter((a) => priorityFeedIds.has(a.feedId) && !archived.get(a.articleId)?.hasEmbedding);
  const EMBEDDING_BATCH_SIZE = 50;
  for (let i = 0; i < priorityItems.length; i += EMBEDDING_BATCH_SIZE) {
    const batch = priorityItems.slice(i, i + EMBEDDING_BATCH_SIZE);
    const vectors = await computeEmbeddings(
      env.AI,
      batch.map((a) => a.title)
    );
    batch.forEach((a, idx) => {
      a.embedding = vectors[idx] ?? null;
    });
  }
  console.log('[cron] 임베딩 사전 계산(새 기사만):', priorityItems.filter((a) => a.embedding).length, '/', priorityItems.length);

  // 중국어 기사 제목은 번역 제목으로 저장 (시트 내보내기·대시보드·긴급 속보에도 번역 제목이 나가도록)
  try {
    const r = await applyChineseTitleTranslations(env, withIds, { maxNew: 30 });
    if (r.translated) console.log('[cron] 중국어 제목 번역:', JSON.stringify(r));
  } catch (err) {
    console.log('[cron] 중국어 제목 번역 실패(무시):', String(err?.message || err));
  }
  const saved = await upsertArchivedArticles(env.DB, withIds, archived);
  console.log('[cron] 아카이브 반영:', JSON.stringify(saved));
  await recordFeedFetchResults(env.DB, fetchResults);

  // 새 기사 링크를 원문 주소로 조금씩 변환 (07시 시트 내보내기·CEO 기사 선정에서 원문을 직접 읽기 위함).
  // 무료 플랜은 실행당 외부 요청 50개 제한 — 피드 수집에 실제로 쓴 수를 빼고 남은 만큼만 쓴다 (일괄 변환이면 요청 1개에 15건).
  // 예전엔 피드당 2회를 미리 잡아, 구글 뉴스 피드가 29개가 되자 변환 몫이 늘 0이었다 (2026-12-13)
  const used = getFetchCount() - fetchesBefore;
  const reserve = BREAKING_REQUEST_RESERVE + USAGE_ALERT_REQUEST_RESERVE + MESSENGER_REQUEST_RESERVE + WATCH_REQUEST_RESERVE + SUBREQUEST_MARGIN + (exportAfter ? EXPORT_REQUEST_RESERVE : 0);
  const decodeBudget = Math.max(0, SUBREQUEST_LIMIT - used - reserve);
  console.log('[cron] 수집 외부 요청:', used, '· 변환에 쓸 수 있는 요청:', decodeBudget);
  try {
    const r = await backfillOriginalLinks(env, decodeBudget);
    if (r.tried) console.log('[cron] 원문 링크 변환:', JSON.stringify(r));
  } catch (err) {
    console.log('[cron] 원문 링크 변환 실패(무시):', String(err?.message || err));
  }
}

/** 긴급 속보 감지 (src/breakingNews.js). search면 구글 뉴스 속보 검색 1개를 따로 받아 후보에 더한다 */
async function runBreakingDetection(env, { search = false } = {}) {
  let extraArticles = [];
  if (search) {
    try {
      const items = await fetchArticlesForFeed(
        { id: null, title: '긴급 속보 검색', category: '속보 검색', rss_url: buildGoogleRssUrl(BREAKING_SEARCH_QUERY) },
        env,
        true
      );
      extraArticles = await toExtraArticles(items);
    } catch (err) {
      console.log('[cron] 속보 검색 실패(무시):', String(err?.message || err));
    }
  }
  return detectBreaking(env, { extraArticles, notify: (payload) => sendPushToAll(env, payload) });
}

// ============================================================
// 라우팅
// ============================================================

async function routeUser(request, env, ctx, user, pathname) {
  const method = request.method;

  if (pathname === '/api/rss' && method === 'GET') {
    return handleGetRss(request, env, ctx, user);
  }
  // 회원도 쓰는 홈 화면 데이터·긴급 속보·속보 푸시 알림 (2026-12-15 사용자 요청: 회원 첫 화면 = 브리핑·꼭 볼 기사·분야별 뉴스, 속보 알림은 어드민과 동일)
  const perms = await permissionsFor(env, user);
  if (pathname === '/api/today-dashboard' && method === 'GET') {
    return handleMemberTodayDashboard(env, ctx, perms);
  }
  if (pathname === '/api/breaking' || pathname.startsWith('/api/push/')) {
    if (!perms.breakingPush) return json({ error: 'FEATURE_DISABLED' }, 403);
  }
  if (pathname === '/api/breaking' && method === 'GET') {
    return json({ breaking: await getBreakingWithShortId(env), vapidPublicKey: env.VAPID_PUBLIC_KEY || null });
  }
  if (pathname === '/api/push/subscribe' && method === 'POST') {
    const body = await readJson(request);
    const r = await addSubscription(env, user.id, body?.subscription, request.headers.get('User-Agent') || '', user.role);
    return json(r, r.ok ? 200 : 400);
  }
  if (pathname === '/api/push/unsubscribe' && method === 'POST') {
    const body = await readJson(request);
    return json(await removeSubscription(env, user.id, String(body?.endpoint || '')));
  }
  if (pathname === '/api/push/test' && method === 'POST') {
    return json(
      await sendPushToAll(
        env,
        { title: 'JD Times 알림 테스트', body: '긴급 속보가 감지되면 이렇게 알려 드립니다.', url: '/', tag: 'jd-times-test' },
        { userId: user.id }
      )
    );
  }
  if (pathname === '/api/digest/hot' && method === 'GET') {
    return handleGetHotDigest(request, env, ctx, user);
  }
  if (pathname === '/api/feeds' && method === 'GET') {
    const category = new URL(request.url).searchParams.get('category');
    return json({ feeds: await getVisibleFeeds(env, user, category), canManageFeeds: user.role === 'admin' || (await getMemberPermissions(env)).feeds });
  }
  // 피드 추가·수정·삭제는 어드민만 (2026-12-08 사용자 요청 — 회원은 어드민이 설정한 피드의 뉴스만 봄)
  if ((pathname === '/api/feeds' || /^\/api\/feeds\/\d+$/.test(pathname)) && method !== 'GET' && user.role !== 'admin' && !(await getMemberPermissions(env)).feeds) {
    return json({ error: 'FEEDS_ADMIN_ONLY' }, 403);
  }
  if (pathname === '/api/feeds' && method === 'POST') {
    return createFeedForUser(env, user.id, await readJson(request), { enforceLimit: false });
  }

  const feedIdMatch = pathname.match(/^\/api\/feeds\/(\d+)$/);
  if (feedIdMatch) {
    const feedId = feedIdMatch[1];
    if (method === 'PATCH') return patchFeedForUser(request, env, user.id, feedId);
    if (method === 'DELETE') return deleteFeedForUser(env, user.id, feedId);
  }

  if (pathname.startsWith('/api/picks') && !(await permissionsFor(env, user)).scraps) {
    return json({ error: 'FEATURE_DISABLED' }, 403);
  }
  if (pathname === '/api/picks/reorder' && method === 'PATCH') {
    return handleReorderPicks(request, env, user);
  }
  if (pathname === '/api/picks' && method === 'GET') {
    return handleGetPicks(request, env, user);
  }
  if (pathname === '/api/picks' && method === 'POST') {
    return handleAddPick(request, env, user);
  }
  const pickIdMatch = pathname.match(/^\/api\/picks\/(.+)$/);
  if (pickIdMatch && method === 'DELETE') {
    return handleRemovePick(env, user, decodeURIComponent(pickIdMatch[1]));
  }

  if (pathname === '/api/articles/status/bulk' && method === 'PATCH') {
    return handleBulkPatchStatus(request, env, user);
  }
  if (pathname === '/api/articles/status' && method === 'PATCH') {
    return handlePatchStatus(request, env, user);
  }

  return json({ error: 'NOT_FOUND' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const { pathname } = new URL(request.url);

    // 짧은 기사 링크(/s/<id>)는 메시지로 받은 사람이 로그인·API 키 없이 열어야 하므로 인증 앞에서 처리
    try {
      const short = await handleShortLink(request, env, pathname, ctx);
      if (short) return short;
    } catch (err) {
      return new Response('링크를 열 수 없습니다.', { status: 500 });
    }

    if (!(await checkApiKey(request, env))) {
      return json({ error: 'UNAUTHORIZED' }, 401);
    }

    try {
      if (pathname === '/api/auth/google' && request.method === 'POST') {
        return await handleGoogleLogin(request, env);
      }

      let user;
      try {
        user = await getSessionUser(request, env, ctx);
        if (user) ctx.waitUntil(saveFallbackUser(request, env, user).catch(() => {}));
      } catch (err) {
        // D1이 막힌 경우(무료 한도 초과 등) — 어드민의 읽기 전용 화면만 KV 저장본으로 통과 (src/authFallback.js)
        user = await getFallbackUser(request, env, pathname);
        if (!user) throw err;
      }
      if (!user) return json({ error: 'LOGIN_REQUIRED' }, 401);

      if (pathname === '/api/auth/me' && request.method === 'GET') {
        return json({ user: { ...publicUser(user), permissions: await permissionsFor(env, user) } });
      }
      if (pathname === '/api/auth/logout' && request.method === 'POST') {
        await deleteFallbackUser(request, env);
        await deleteSession(request, env);
        return json({ ok: true });
      }

      // 승인 대기/정지 계정은 위의 본인 정보 조회·로그아웃만 가능
      if (user.status !== 'active') {
        return json({ error: user.status === 'pending' ? 'ACCOUNT_PENDING' : 'ACCOUNT_SUSPENDED' }, 403);
      }

      if (pathname.startsWith('/api/admin/')) {
        if (user.role !== 'admin') return json({ error: 'FORBIDDEN' }, 403);
        return await routeAdmin(request, env, ctx, user, pathname);
      }

      return await routeUser(request, env, ctx, user, pathname);
    } catch (err) {
      return json({ error: 'INTERNAL_ERROR', detail: String(err?.message || err) }, 500);
    }
  },

  /**
   * Cloudflare Cron Trigger 진입점 — Cron은 하나('*\/30 * * * *', src/cronPlan.js의 CRON)이고, 실행 시각(KST)을 보고 할 일을 정한다.
   * (2026-12-07 예전 Cron 4개를 1개로 통합. 일정은 src/cronPlan.js 참고)
   */
  async scheduled(event, env, ctx) {
    const plan = planCronRun(event.scheduledTime);
    if (event.cron !== CRON) console.log(`[cron] 예상과 다른 Cron 문자열: ${event.cron} (wrangler.toml과 src/cronPlan.js의 CRON을 맞출 것)`);
    console.log('[cron] 계획:', JSON.stringify(plan));

    // 00:00 KST — 스크랩 마감(그날 23:59)이 지난 직후 '보안'·'LG전자' 피드 기사의 스크랩/북마크 표시 상태 리셋
    if (plan.markerReset) {
      ctx.waitUntil(
        getFeedOwnerId(env.DB).then((ownerId) => resetDailyMarkers(env.DB, PRIORITY_FEED_TITLES, { ownerId }))
          .then((r) => console.log('[cron] 보안·LG전자 표시 리셋:', JSON.stringify(r)))
          .catch((err) => console.log('[cron] 표시 리셋 실패:', String(err?.message || err)))
      );
    }
    // 00:00 KST — 3일 넘은 기사의 임베딩 캐시 비우기 (D1 무료 용량 보호, 쓰기만 하고 외부 요청 없음)
    if (plan.embeddingCleanup) {
      ctx.waitUntil(
        clearOldEmbeddings(env.DB)
          .then((r) => console.log('[cron] 임베딩 정리:', JSON.stringify(r)))
          .catch((err) => console.log('[cron] 임베딩 정리 실패:', String(err?.message || err)))
      );
    }
    // 매 30분: 무료 한도 사용량이 50%·70%를 넘으면 푸시 알림 (src/usageAlert.js — D1을 쓰지 않음)
    ctx.waitUntil(
      checkUsageAlert(env)
        .then((r) => (r.alerts || r.skipped) && console.log('[cron] 한도 알림:', JSON.stringify(r).slice(0, 300)))
        .catch((err) => console.log('[cron] 한도 알림 실패:', String(err?.message || err)))
    );
    // 흐름 고장 점검: 새 문제·복구가 있을 때만 어드민 폰에 푸시 (src/pipelineWatch.js, 2026-12-22)
    ctx.waitUntil(
      checkPipeline(env, { now: event.scheduledTime, roundsOnly: plan.pipelineWatch === 'rounds', getDashboard: (e) => getTodayDashboard(e) })
        .then((r) => (r.problems?.length || r.recovered) && console.log('[cron] 흐름 점검:', JSON.stringify(r).slice(0, 300)))
        .catch((err) => console.log('[cron] 흐름 점검 실패:', String(err?.message || err)))
    );
    // 07:30·13:00·17:00부터 30분 간격으로 새 회차를 찾아 사내 메신저로 한 번 보낸다 (비밀값 MESSENGER_WEBHOOK_URL이 있을 때만)
    if (plan.messengerSend) {
      ctx.waitUntil(
        // force: 저장본(stale-while-revalidate)을 쓰면 정각 틱이 새 회차를 못 봐 30분씩 늦는다 (2026-12-22 13:00). 이미 보낸 회차는 이 호출 전에 끝나므로 시트 읽기는 하루 6번 이내.
        sendLatestRunToMessenger(env, { now: event.scheduledTime, getDashboard: (e) => getTodayDashboard(e, { force: true }) })
          .then((r) => console.log('[cron] 메신저 전송:', JSON.stringify(r).slice(0, 300)))
          .catch((err) => console.log('[cron] 메신저 전송 실패:', String(err?.message || err)))
      );
    }
    if (plan.work === 'none') return;

    // 모든 수집·변환 실행이 끝나면 긴급 속보를 확인한다. 변환만 하는 정각엔 속보 검색 1개를 따로 받아 함께 본다.
    const thenBreaking = (work, { search = false } = {}) =>
      work
        .catch((err) => console.log('[cron] 작업 실패:', String(err?.message || err)))
        .then(() => runBreakingDetection(env, { search }))
        .then((r) => console.log('[cron] 긴급 속보:', JSON.stringify(r).slice(0, 300)))
        .catch((err) => console.log('[cron] 긴급 속보 확인 실패:', String(err?.message || err)));
    // 낮 내보내기 시각(dailyExport.js INTRADAY_EXPORT_HOURS_KST) — 그 시각의 원래 작업이 끝난 뒤 시트 내보내기를 한 번 더 한다
    // (Today News 대시보드 예약 작업 12:30·16:30이 지난 12시간 기사를 시트에서 읽기 때문. 이미 있는 기사ID는 Apps Script가 건너뜀)
    const thenIntradayExport = (work) =>
      plan.intradayExport
        ? work
            .catch((err) => console.log('[cron] 작업 실패:', String(err?.message || err))) // 수집이 실패해도 내보내기는 한다
            .then(() => sendDailyExport(env, { endMs: event.scheduledTime, readyOnly: true }))
            .then((r) => console.log('[cron] 낮 시트 내보내기:', JSON.stringify(r).slice(0, 300)))
            .catch((err) => console.log('[cron] 낮 시트 내보내기 실패:', String(err?.message || err)))
        : work;

    if (plan.work === 'decode') {
      // 수집하지 않는 정각 — 원문 링크 변환만 (외부 요청 50개 한도를 변환에 거의 다 씀).
      // 낮 내보내기가 있는 시각엔 그 요청 1개 몫, 속보 확인 몫을 남겨 둔다
      ctx.waitUntil(
        thenBreaking(
          thenIntradayExport(
            backfillOriginalLinks(env, (plan.intradayExport ? DECODE_ONLY_BUDGET - 1 : DECODE_ONLY_BUDGET) - BREAKING_REQUEST_RESERVE - USAGE_ALERT_REQUEST_RESERVE - MESSENGER_REQUEST_RESERVE - WATCH_REQUEST_RESERVE)
              .then((r) => console.log('[cron] 원문 링크 변환:', JSON.stringify(r)))
              .catch((err) => console.log('[cron] 원문 링크 변환 실패:', String(err?.message || err)))
          ),
          { search: true }
        )
      );
    } else if (plan.dailyExport) {
      // 06:30 KST — 수집(+원문 링크 변환) 후 지난 24시간 수집분을 구글 시트로 내보낸다 (07:00 대시보드 회차보다 먼저)
      ctx.waitUntil(
        thenBreaking(
          runScheduledArchive(env, { writeCache: plan.rssCacheWrite, exportAfter: true })
            .then(() => sendDailyExport(env, { endMs: dailyExportEndMs(event.scheduledTime) })) // 이번 실행의 수집분까지
            .then((r) => console.log('[cron] 시트 내보내기:', JSON.stringify(r).slice(0, 300)))
            .catch((err) => console.log('[cron] 시트 내보내기 실패:', String(err?.message || err)))
        )
      );
    } else {
      // 수집 (06:30~10:00 KST는 30분마다, 그 밖엔 시간대표의 수집 시각)
      ctx.waitUntil(thenBreaking(thenIntradayExport(runScheduledArchive(env, { writeCache: plan.rssCacheWrite, exportAfter: plan.intradayExport }))));
    }
  },
};
