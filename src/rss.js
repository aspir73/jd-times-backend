/**
 * RSS 프록시 수집기
 * - 구글 봇 차단(403/429) 회피를 위한 User-Agent / Header 위장
 * - Cloudflare KV에 15분(900초) 신선도 기준으로 캐싱하여 구글 서버 직접 요청 최소화
 * - stale-while-revalidate: direct fetch와 rss2json 대체 경로를 모두 시도했는데도 둘 다
 *   실패/타임아웃일 때만, 마지막 수단으로 만료된 캐시를 서빙한다(fetchArticlesForFeed 참고).
 *   주의: fetchRssWithCache/fetchViaRss2Json 각각의 내부에서 실패를 삼키고 캐시로 폴백하면 안
 *   된다 — 그러면 direct가 실패해도 "성공"한 것처럼 보여서 rss2json 쪽을 아예 시도하지 못하고,
 *   결과적으로 새 기사가 있어도 계속 예전 캐시만 보여주는 문제가 생긴다(실제로 겪었던 버그).
 */
import { isJunkTitle } from './utils/articleText.js';

const CACHE_FRESH_SECONDS = 900; // 15분 이내면 신선하다고 보고 캐시를 그대로 서빙
const CACHE_STORAGE_SECONDS = 60 * 60 * 24 * 3; // KV 보관 기간(신선도와 별개, 완전 유실 방지용 안전판) — 3일
const FETCH_TIMEOUT_MS = 6000; // 구글 응답이 느릴 때 무한정 기다리지 않기 위한 타임아웃

const DESKTOP_CHROME_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept':
    'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  'Referer': 'https://www.google.com/',
  'sec-ch-ua': '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'same-origin',
  'Upgrade-Insecure-Requests': '1',
};

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 이 isolate가 피드 수집에 보낸 외부 요청 수. 수집 실행이 끝난 뒤 남은 몫(실행당 50개)만큼 링크를 변환하는 데 쓴다.
// 동시에 처리 중인 앱 요청의 몫이 섞이면 많게 세어져 변환을 덜 할 뿐이다.
let fetchCount = 0;
export const getFetchCount = () => fetchCount;

async function fetchWithTimeout(url, options, timeoutMs) {
  fetchCount++;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Cloudflare KV 키는 UTF-8 기준 최대 512바이트. 검색 조건이 긴 구글 뉴스 피드(한글은 글자당 3바이트)는
// "rss:<주소>"가 이를 넘어 KV가 414로 거부하고, 그 예외 때문에 피드 수집 전체가 실패했다(2026-11-16 보안 피드).
const KV_KEY_MAX_BYTES = 512;
const utf8 = new TextEncoder();

/**
 * 피드 주소별 캐시 키. 512바이트 이내면 예전과 같은 "prefix:주소" 그대로(기존 캐시 계속 사용),
 * 넘으면 주소의 SHA-256 해시로 대신한다("prefix:sha256:<64자 hex>", 항상 80바이트 미만).
 */
export async function rssCacheKey(prefix, rssUrl) {
  const plain = `${prefix}:${rssUrl}`;
  if (utf8.encode(plain).length <= KV_KEY_MAX_BYTES) return plain;
  const digest = await crypto.subtle.digest('SHA-256', utf8.encode(rssUrl));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${prefix}:sha256:${hex}`;
}

/**
 * 캐시 항목을 읽는다 (신선도와 무관하게 있으면 반환, 형식이 깨졌거나 KV 오류면 null).
 * 캐시는 보조 수단이라 KV 쪽 문제로 피드 수집 자체가 실패하면 안 된다.
 */
async function readCacheEntry(kv, cacheKey) {
  let raw;
  try {
    raw = await kv.get(cacheKey);
  } catch (err) {
    console.log('[rss] KV 캐시 읽기 실패(무시하고 계속):', cacheKey.slice(0, 80), err?.message);
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null; // 예전 포맷(순수 XML 문자열) 등 — 캐시 없는 것으로 취급
  }
}

/** 캐시 저장. 실패해도(용량/키 문제 등) 방금 받아온 데이터는 그대로 쓰도록 예외를 삼킨다 */
async function writeCacheEntry(kv, cacheKey, entry) {
  try {
    await kv.put(cacheKey, JSON.stringify(entry), { expirationTtl: CACHE_STORAGE_SECONDS });
  } catch (err) {
    console.log('[rss] KV 캐시 저장 실패(무시하고 계속):', cacheKey.slice(0, 80), err?.message);
  }
}

function isFreshEntry(entry) {
  return !!entry?.fetchedAt && Date.now() - entry.fetchedAt < CACHE_FRESH_SECONDS * 1000;
}

/**
 * KV 캐시가 신선하면(15분 이내) 그대로 반환, 아니면(또는 force) 실시간으로 새로 받아온다.
 * 실시간 fetch가 실패/타임아웃이면 예외를 던진다 — 캐시 폴백은 여기서 하지 않고
 * fetchArticlesForFeed가 rss2json까지 다 시도해본 뒤 최종적으로 처리한다.
 * @param {string} rssUrl
 * @param {KVNamespace} kv - env.RSS_CACHE 바인딩
 * @returns {Promise<string>} 원본 XML 텍스트
 */
export async function fetchRssWithCache(rssUrl, kv, force = false, { writeCache = true } = {}) {
  const cacheKey = await rssCacheKey('rss', rssUrl);

  if (!force) {
    const cached = await readCacheEntry(kv, cacheKey);
    if (isFreshEntry(cached)) return cached.xml;
  }

  const MAX_ATTEMPTS = 2; // 타임아웃이 있으니 재시도는 줄여서 최악의 대기 시간을 제한
  let lastError;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(rssUrl, { headers: DESKTOP_CHROME_HEADERS }, FETCH_TIMEOUT_MS);
    } catch (err) {
      lastError = err; // 타임아웃(AbortError) 포함 — 계속 느릴 가능성이 높으므로 재시도하지 않고 종료
      break;
    }

    if (res.ok) {
      const xmlText = await res.text();
      if (writeCache) await writeCacheEntry(kv, cacheKey, { xml: xmlText, fetchedAt: Date.now() });
      return xmlText;
    }

    lastError = new Error(`RSS fetch failed (${res.status}): ${rssUrl}`);
    if (!RETRYABLE_STATUS.has(res.status) || attempt === MAX_ATTEMPTS) break;

    // 지수 백오프: 500ms, 1500ms
    await sleep(500 * Math.pow(3, attempt - 1));
  }

  throw lastError;
}

/**
 * rss2json.com을 경유한 RSS 수집 (직접 fetch가 구글에 차단될 때의 대체 경로).
 * rss2json 서버가 대신 구글에 요청하므로 Worker의 IP 차단 문제를 우회할 수 있음.
 * @param {string} rssUrl
 * @param {string} apiKey - rss2json.com 무료 계정에서 발급받은 API 키 (없으면 최근 10건만 조회 가능)
 * @param {KVNamespace} kv
 */
export async function fetchViaRss2Json(rssUrl, apiKey, kv, force = false, { writeCache = true } = {}) {
  const cacheKey = await rssCacheKey('rss2json', rssUrl);

  if (!force) {
    const cached = await readCacheEntry(kv, cacheKey);
    if (isFreshEntry(cached)) return cached.items;
  }

  const proxyUrl = new URL('https://api.rss2json.com/v1/api.json');
  proxyUrl.searchParams.set('rss_url', rssUrl);
  if (apiKey) {
    proxyUrl.searchParams.set('api_key', apiKey);
    proxyUrl.searchParams.set('count', '50');
    proxyUrl.searchParams.set('order_by', 'pubDate');
    proxyUrl.searchParams.set('order_dir', 'desc');
  }

  const res = await fetchWithTimeout(proxyUrl.toString(), {}, FETCH_TIMEOUT_MS);
  if (!res.ok) {
    throw new Error(`rss2json fetch failed (${res.status}): ${rssUrl}`);
  }

  const data = await res.json();
  if (data.status !== 'ok') {
    throw new Error(`rss2json returned error: ${data.message || 'unknown'}`);
  }

  if (writeCache) await writeCacheEntry(kv, cacheKey, { items: data.items, fetchedAt: Date.now() });
  return data.items;
}

/** rss2json.com 응답 아이템을 내부 article 포맷으로 변환 (parseRssItems와 동일한 후처리 적용) */
export function parseRss2JsonItems(items, feedMeta = {}) {
  return items.map((item) => {
    let title = (item.title || '').trim();
    const link = item.link || '';
    const pubDate = item.pubDate || '';
    let source = item.author || '';

    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    } else if (!source && title.includes(' - ')) {
      const parts = title.split(' - ');
      source = parts[parts.length - 1].trim();
      title = parts.slice(0, -1).join(' - ').trim();
    }

    const rawDescription = (item.description || item.content || '').replace(/<[^>]+>/g, ' ');
    const summary = extractSummary(rawDescription, title, source);

    return {
      title,
      link,
      pubDate,
      source: source || feedMeta.title || '',
      category: feedMeta.category || '일반',
      feedId: feedMeta.id ?? null,
      feedTitle: feedMeta.title || '',
      summary,
    };
  })
    // 제목이 언론사 이름·도메인뿐인 항목(구글 뉴스가 색인한 봇 차단 페이지 등, 예: '- AI Business')은 기사가 아니다
    .filter((item) => !isJunkTitle(item.title, item.source));
}

/**
 * direct/rss2json 둘 다 실시간 수집에 실패했을 때 마지막 수단으로 쓰는 폴백.
 * 두 캐시(direct, rss2json) 중 더 최근에 갱신된 쪽을 골라서 서빙한다 — 데이터 없이 실패하는
 * 것보다는 오래된 기사라도 보여주는 게 낫기 때문. 어느 쪽 캐시도 없으면 그제서야 예외를 던진다.
 */
async function fallbackToStaleCache(env, feed, feedMeta) {
  const directEntry = await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss', feed.rss_url));
  const rss2jsonEntry = env.RSS2JSON_API_KEY
    ? await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss2json', feed.rss_url))
    : null;

  const directTime = directEntry?.fetchedAt ?? -1;
  const rss2jsonTime = rss2jsonEntry?.fetchedAt ?? -1;

  if (directTime < 0 && rss2jsonTime < 0) {
    throw new Error(`실시간 수집 실패, 캐시도 없음: ${feed.rss_url}`);
  }

  if (directTime >= rss2jsonTime) {
    console.log('[rss] 실시간 수집 실패 — 오래된 캐시로 폴백(direct):', feed.rss_url, new Date(directTime).toISOString());
    return parseRssItems(directEntry.xml, feedMeta);
  }
  console.log('[rss] 실시간 수집 실패 — 오래된 캐시로 폴백(rss2json):', feed.rss_url, new Date(rss2jsonTime).toISOString());
  return parseRss2JsonItems(rss2jsonEntry.items, feedMeta);
}

/**
 * 피드 하나에 대해 기사를 수집하는 최상위 함수.
 * 0) 직접 fetch 캐시, rss2json 캐시 중 신선한(15분 이내) 게 있으면 바로 사용 — 구글이 특정
 *    피드에서 계속 느릴 때(실측: 27~30초) 이미 신선한 대체 캐시가 있는데도 매번 direct fetch
 *    타임아웃(6초)을 다시 치르는 낭비를 막기 위함.
 * 1) 없으면(또는 force) 직접 fetch를 실시간으로 시도 → 실패 시
 * 2) RSS2JSON_API_KEY가 설정되어 있으면 rss2json.com 경유로 실시간 재시도 → 그래도 실패 시
 * 3) 마지막 수단으로 오래된 캐시 서빙 (fallbackToStaleCache)
 *
 * 주의: 1)/2) 각각에서 실패를 조용히 캐시로 무마하면 안 된다 — direct가 막혀도 "성공"한 것처럼
 * 보여서 rss2json을 아예 시도하지 못하고, 결과적으로 새 기사가 있어도 계속 예전 캐시만 보여주는
 * 문제가 생긴다(실제로 겪은 버그: 구글에 새 기사가 있는데도 8시간 넘게 업데이트가 안 됨).
 * @param {{id, rss_url, title, category}} feed
 * @param {{RSS_CACHE: KVNamespace, RSS2JSON_API_KEY?: string}} env
 */
const DECODE_PROXY_URL_KV_KEY = 'system:decode_proxy_url';
const NAS_RSS_TIMEOUT_MS = 10000;

/**
 * NAS 릴레이의 /rss 경로로 구글 뉴스 RSS를 받는다. 릴레이 주소는 링크 변환과 같은 KV 키(…/decode)에서
 * 경로만 /rss로 바꿔 쓴다. 구글 뉴스가 아닌 주소, 릴레이 미설정·장애, <rss가 아닌 응답이면 null.
 * writeCache면 직접 수집과 같은 캐시 키에 저장해 두어 이후 장애 때 만료 캐시 폴백에도 쓰인다
 * (KV 쓰기 한도 때문에 정기 수집 중 하루 4번만 — src/cronPlan.js rssCacheWrite).
 * @returns {Promise<string|null>} RSS XML
 */
export async function fetchRssViaNasRelay(rssUrl, env, { writeCache = false } = {}) {
  try {
    if (!env.RSS_CACHE || new URL(rssUrl).hostname !== 'news.google.com') return null;
    const base = await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY);
    if (!base) return null;
    const relay = new URL(base);
    relay.pathname = relay.pathname.replace(/\/decode\/?$/, '') + '/rss';
    relay.search = '';
    relay.searchParams.set('url', rssUrl);
    const res = await fetchWithTimeout(
      relay.toString(),
      { headers: env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {} },
      NAS_RSS_TIMEOUT_MS
    );
    if (!res.ok) {
      console.log('[rss] NAS 릴레이 실패, status:', res.status);
      return null;
    }
    const xml = await res.text();
    if (!/<rss[\s>]/.test(xml.slice(0, 500))) return null;
    if (writeCache) await writeCacheEntry(env.RSS_CACHE, await rssCacheKey('rss', rssUrl), { xml, fetchedAt: Date.now() });
    return xml;
  } catch (err) {
    console.log('[rss] NAS 릴레이 예외:', String(err?.message || err));
    return null;
  }
}

/**
 * @param {{writeCache?: boolean}} [opts] writeCache: 받아 온 원본을 KV에 장애 대비용으로 저장할지 (기본 안 함 — KV 하루 쓰기 1,000번 한도)
 */
export async function fetchArticlesForFeed(feed, env, force = false, { writeCache = false, skipNas = false } = {}) {
  const feedMeta = { id: feed.id, title: feed.title, category: feed.category };

  if (!force) {
    const freshDirect = await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss', feed.rss_url));
    if (isFreshEntry(freshDirect)) return parseRssItems(freshDirect.xml, feedMeta);

    if (env.RSS2JSON_API_KEY) {
      const freshRss2json = await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss2json', feed.rss_url));
      if (isFreshEntry(freshRss2json)) return parseRss2JsonItems(freshRss2json.items, feedMeta);
    }
  }

  // 0차: 구글 뉴스 주소는 NAS 릴레이(가정용 IP)로 먼저 받는다. 구글이 Worker(Cloudflare IP)의 RSS 요청과
  // rss2json까지 막는 일이 생겨서(2026-12-03, 새로 추가한 피드는 어느 경로로도 못 받음) 추가했다.
  const viaNas = skipNas ? null : await fetchRssViaNasRelay(feed.rss_url, env, { writeCache });
  if (viaNas) return parseRssItems(viaNas, feedMeta);

  try {
    // 신선한 캐시가 없다고 이미 확인했으니(또는 force) 항상 실시간으로 시도
    const xml = await fetchRssWithCache(feed.rss_url, env.RSS_CACHE, true, { writeCache });
    return parseRssItems(xml, feedMeta);
  } catch (directError) {
    if (!env.RSS2JSON_API_KEY) {
      return fallbackToStaleCache(env, feed, feedMeta);
    }
    try {
      const items = await fetchViaRss2Json(feed.rss_url, env.RSS2JSON_API_KEY, env.RSS_CACHE, true, { writeCache });
      return parseRss2JsonItems(items, feedMeta);
    } catch {
      return fallbackToStaleCache(env, feed, feedMeta);
    }
  }
}

const GOOGLE_BATCH_SIZE = 20; // NAS 릴레이 /rss-google-batch 상한
const GOOGLE_BATCH_TIMEOUT_MS = 45000;
// 묶음 수집에 실패한 피드를 하나씩 다시 받는 상한. 피드당 요청이 최대 3개(직접 2번 + rss2json)라서
// 전부 다시 받으면 NAS 장애 때 실행당 외부 요청 50개를 넘는다.
const GOOGLE_SINGLE_RETRY_MAX = 8;

/**
 * 구글 뉴스 피드 여러 개를 NAS 릴레이 POST /rss-google-batch로 묶어서 받는다 (요청 1번에 최대 20개).
 * 피드마다 요청 1개를 쓰면 피드가 늘수록 실행당 외부 요청 50개 한도에 걸린다 (2026-12-13).
 * 실패한 피드는 최대 8개만 예전 경로(직접 → rss2json → 만료 캐시)로 다시 받고, 나머지는 다음 실행에 맡긴다.
 * 릴레이가 묶음 경로를 모르면(404) 예전처럼 하나씩 받는다.
 * @param {{force?: boolean, writeCache?: boolean}} [opts] force=false면 신선한 KV 캐시가 있는 피드는 요청하지 않는다
 * @returns {Promise<PromiseSettledResult<Array>[]>} feeds와 같은 순서 (Promise.allSettled와 같은 모양)
 */
export async function fetchGoogleFeeds(feeds, env, { force = true, writeCache = false } = {}) {
  const out = new Array(feeds.length);
  const metaOf = (f) => ({ id: f.id, title: f.title, category: f.category });
  const done = (i, value) => (out[i] = { status: 'fulfilled', value });

  let pending = feeds.map((_, i) => i);
  if (!force) {
    const cached = await Promise.all(
      feeds.map(async (f) => {
        const direct = await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss', f.rss_url));
        if (isFreshEntry(direct)) return parseRssItems(direct.xml, metaOf(f));
        if (!env.RSS2JSON_API_KEY) return null;
        const viaJson = await readCacheEntry(env.RSS_CACHE, await rssCacheKey('rss2json', f.rss_url));
        return isFreshEntry(viaJson) ? parseRss2JsonItems(viaJson.items, metaOf(f)) : null;
      })
    );
    cached.forEach((items, i) => items && done(i, items));
    pending = pending.filter((i) => !cached[i]);
  }
  if (pending.length === 0) return out;

  const failed = new Map(); // index → 사유
  const unbatched = []; // 릴레이가 예전 버전
  const base = env.RSS_CACHE ? await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY).catch(() => null) : null;
  if (!base) {
    pending.forEach((i) => failed.set(i, 'NAS_RELAY_NOT_CONFIGURED'));
  } else {
    const relay = new URL(base);
    relay.pathname = relay.pathname.replace(/\/decode\/?$/, '') + '/rss-google-batch';
    relay.search = '';
    const chunks = [];
    for (let i = 0; i < pending.length; i += GOOGLE_BATCH_SIZE) chunks.push(pending.slice(i, i + GOOGLE_BATCH_SIZE));

    await Promise.all(
      chunks.map(async (chunk) => {
        const fail = (error) => chunk.forEach((i) => failed.set(i, error));
        try {
          const res = await fetchWithTimeout(
            relay.toString(),
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {}),
              },
              body: JSON.stringify({ urls: chunk.map((i) => feeds[i].rss_url) }),
            },
            GOOGLE_BATCH_TIMEOUT_MS
          );
          if (res.status === 404) return void unbatched.push(...chunk);
          if (!res.ok) return fail(`NAS_RSS_BATCH_${res.status}`);
          const data = await res.json();
          if (!Array.isArray(data?.results) || data.results.length !== chunk.length) return fail('NAS_RSS_BATCH_BAD_RESPONSE');
          await Promise.all(
            chunk.map(async (i, n) => {
              const r = data.results[n];
              if (!r?.ok || typeof r.xml !== 'string') return void failed.set(i, String(r?.error || 'FAILED'));
              if (writeCache) {
                const key = await rssCacheKey('rss', feeds[i].rss_url);
                await writeCacheEntry(env.RSS_CACHE, key, { xml: r.xml, fetchedAt: Date.now() });
              }
              done(i, parseRssItems(r.xml, metaOf(feeds[i])));
            })
          );
        } catch (err) {
          fail(`NAS_RSS_BATCH_ERROR: ${String(err?.message || err).slice(0, 80)}`);
        }
      })
    );
    console.log('[rss] 구글 RSS 묶음 수집:', pending.length - failed.size - unbatched.length, '/', pending.length);
  }

  // 30분마다 시작 위치를 옮겨, NAS 장애가 길어져도 같은 8개만 반복하지 않게 한다
  const failedIdx = [...failed.keys()];
  const start = failedIdx.length ? (Math.floor(Date.now() / 1800000) * GOOGLE_SINGLE_RETRY_MAX) % failedIdx.length : 0;
  const retry = [...failedIdx.slice(start), ...failedIdx.slice(0, start)].slice(0, GOOGLE_SINGLE_RETRY_MAX);
  const single = [...unbatched.map((i) => [i, false]), ...retry.map((i) => [i, true])];
  const singles = await Promise.allSettled(
    single.map(([i, skipNas]) => fetchArticlesForFeed(feeds[i], env, true, { writeCache, skipNas }))
  );
  single.forEach(([i], n) => (out[i] = singles[n]));
  failed.forEach((error, i) => {
    if (!out[i]) out[i] = { status: 'rejected', reason: new Error(error) };
  });
  return out;
}

export function extractSummary(rawDescription, title, source) {
  if (!rawDescription) return '';
  // 구글 뉴스 description은 이중 이스케이프돼 있어 decodeEntities 뒤에도 '&nbsp;'가 글자 그대로 남는다
  // ("제목&nbsp;&nbsp;언론사") → 공백으로 바꿔야 아래의 '제목+언론사뿐인지' 비교가 맞는다
  const cleaned = rawDescription
    .replace(/&nbsp;| /gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const titleNorm = (title || '').replace(/\s+/g, ' ').trim();
  const comboNorm = `${titleNorm} ${source || ''}`.replace(/\s+/g, ' ').trim();
  // 구글 뉴스 description은 실제 요약이 아니라 "제목 + 언론사명" 링크뿐인 경우가 대부분 → 그런 경우는 빈 값 처리
  if (!cleaned || cleaned === titleNorm || cleaned === comboNorm || cleaned.length <= titleNorm.length + 2) {
    return '';
  }
  return cleaned;
}

function decodeEntities(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<[^>]+>/g, '') // 남은 하위 태그(예: <b>) 제거
    .trim();
}

function extractTag(itemXml, tag) {
  const match = itemXml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? decodeEntities(match[1]) : '';
}

/**
 * 구글 뉴스 RSS의 <item> 블록을 파싱.
 * 구글 뉴스 특성상 <source>가 언론사명, <title>이 "제목 - 언론사" 형태인 경우가 많아 분리 처리.
 */
export function parseRssItems(xmlText, feedMeta = {}) {
  const itemBlocks = xmlText.match(/<item[\s\S]*?<\/item>/gi) || [];

  return itemBlocks.map((itemXml) => {
    let title = extractTag(itemXml, 'title');
    const link = extractTag(itemXml, 'link');
    const pubDate = extractTag(itemXml, 'pubDate');
    let source = extractTag(itemXml, 'source');

    // 구글 뉴스 형식: "실제 제목 - 언론사명"
    // <source> 태그가 이미 있어도 title 끝에 동일한 언론사명이 접미사로 붙어있는 경우가 많아 별도 제거.
    if (source && title.endsWith(` - ${source}`)) {
      title = title.slice(0, -(source.length + 3)).trim();
    } else if (!source && title.includes(' - ')) {
      const parts = title.split(' - ');
      source = parts[parts.length - 1].trim();
      title = parts.slice(0, -1).join(' - ').trim();
    }

    const rawDescription = extractTag(itemXml, 'description');
    const summary = extractSummary(rawDescription, title, source);

    return {
      title,
      link,
      pubDate,
      source: source || feedMeta.title || '',
      category: feedMeta.category || '일반',
      feedId: feedMeta.id ?? null,
      feedTitle: feedMeta.title || '',
      summary,
    };
  })
    // 제목이 언론사 이름·도메인뿐인 항목(구글 뉴스가 색인한 봇 차단 페이지 등, 예: '- AI Business')은 기사가 아니다
    .filter((item) => !isJunkTitle(item.title, item.source));
}

// ───────────────────────── 외신 매체 RSS (NAS 일괄 수집) ─────────────────────────

/** 구글 뉴스 검색 피드인지 (아니면 매체 자체 RSS — 삼성 뉴스룸, The Verge 등) */
export function isGoogleNewsFeed(feed) {
  try {
    return new URL(feed.rss_url).hostname === 'news.google.com';
  } catch {
    return false;
  }
}

const OUTLET_BATCH_SIZE = 20; // NAS 릴레이 /rss-batch 상한
const OUTLET_BATCH_TIMEOUT_MS = 45000;

/**
 * 매체 자체 RSS 피드 여러 개를 NAS 릴레이 POST /rss-batch로 한꺼번에 받는다 (요청 1번에 최대 20개).
 * 무료 플랜의 실행당 외부 요청 50개 제한 때문에 매체마다 따로 받지 않는다. NAS가 RSS/Atom을 해석해
 * 최근 48시간·피드당 30건만 돌려주므로 Worker의 CPU 부담도 작다.
 * @returns {Promise<Map<number, {ok:true, items:Array}|{ok:false, error:string}>>} feed.id → 결과.
 *   릴레이 미설정·장애면 모든 피드가 {ok:false}.
 */
export async function fetchOutletFeedsViaNas(feeds, env) {
  const out = new Map();
  const fail = (list, error) => list.forEach((f) => out.set(f.id, { ok: false, error }));
  const base = env.RSS_CACHE ? await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY).catch(() => null) : null;
  if (!base) {
    fail(feeds, 'NAS_RELAY_NOT_CONFIGURED');
    return out;
  }
  const relay = new URL(base);
  relay.pathname = '/rss-batch';
  relay.search = '';

  for (let i = 0; i < feeds.length; i += OUTLET_BATCH_SIZE) {
    const chunk = feeds.slice(i, i + OUTLET_BATCH_SIZE);
    try {
      const res = await fetchWithTimeout(
        relay.toString(),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {}),
          },
          body: JSON.stringify({ urls: chunk.map((f) => f.rss_url) }),
        },
        OUTLET_BATCH_TIMEOUT_MS
      );
      if (!res.ok) {
        fail(chunk, `NAS_RSS_BATCH_${res.status}`);
        continue;
      }
      const data = await res.json();
      if (!Array.isArray(data?.results) || data.results.length !== chunk.length) {
        fail(chunk, 'NAS_RSS_BATCH_BAD_RESPONSE');
        continue;
      }
      chunk.forEach((feed, idx) => {
        const r = data.results[idx];
        if (!r?.ok || !Array.isArray(r.items)) {
          out.set(feed.id, { ok: false, error: String(r?.error || 'FAILED') });
          return;
        }
        out.set(feed.id, {
          ok: true,
          items: r.items
            .filter((it) => it && typeof it.title === 'string' && /^https?:\/\//.test(it.link || ''))
            .map((it) => ({
              title: it.title,
              link: it.link,
              pubDate: it.pubDate || '',
              source: feed.title || '', // 매체 RSS는 피드 이름이 곧 언론사 (예: The Verge)
              category: feed.category || '일반',
              feedId: feed.id,
              feedTitle: feed.title || '',
              summary: extractSummary(it.summary || '', it.title, feed.title),
            })),
        });
      });
    } catch (err) {
      fail(chunk, `NAS_RSS_BATCH_ERROR: ${String(err?.message || err).slice(0, 80)}`);
    }
  }
  return out;
}
