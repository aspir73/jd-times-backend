import { cleanLeadSummary } from './articleText.js';

/**
 * 구글 뉴스 RSS의 리다이렉트 링크(news.google.com/rss/articles/CBMi...)를
 * 실제 원본 기사 URL로 디코딩한다.
 *
 * 참고: 옛날 구글 뉴스 링크는 URL을 단순 Base64로 인코딩했지만, 지금 형태(CBMi...로 시작하는
 * 긴 문자열)는 구글 내부 protobuf 포맷이라 Base64 디코딩으로는 원본 URL이 나오지 않는다
 * (직접 디코딩해보면 사람이 읽을 수 없는 바이너리가 나옴). 그래서 구글이 공식 문서화하지 않은
 * 내부 batchexecute API를 호출하는 방식(커뮤니티에서 리버스 엔지니어링됨)을 쓴다.
 *
 * 실패할 수 있다는 전제로 항상 안전하게 폴백하도록 작성했다:
 * 0) (설정된 경우) NAS 등 가정용 IP에서 돌아가는 전용 릴레이 서버 경유 시도 → 실패 시
 * 1) batchexecute API 직접 호출 시도 → 실패 시
 * 2) 일반 HTTP 리다이렉트를 그냥 따라가 보기(가끔 통할 때가 있음) → 그래도 실패 시
 * 3) 원본 구글 링크 그대로 반환
 *
 * 0)이 있는 이유: 구글이 Cloudflare Workers의 IP 대역에서 오는 news.google.com 요청을
 * 차단한다(실측 확인 — 503 응답, 같은 헤더로 일반 IP에서 보내면 정상 동작함). 그래서 1)/2)는
 * Worker에서 직접 실행하면 사실상 항상 실패하고, 0)이 설정돼 있으면 그게 주로 쓰이게 된다.
 * 0)이 설정 안 돼 있거나(KV에 주소 없음) 실패하면 그대로 1)/2)/3)으로 넘어간다.
 *
 * NAS 릴레이 주소는 wrangler secret이 아니라 KV(env.RSS_CACHE, 키 `system:decode_proxy_url`)에서
 * 읽는다. Cloudflare Quick Tunnel은 예고 없이 세션이 끊기고 그때마다 주소가 바뀌는데, NAS의
 * watchdog(nas-decode-server/watchdog.js)가 끊긴 걸 감지하면 재연결 후 새 주소를 이 KV 키에
 * 직접 써준다 — Worker를 재배포하거나 시크릿을 수동으로 갱신할 필요 없이 다음 요청부터 바로
 * 새 주소를 쓰게 된다. 인증 토큰(DECODE_PROXY_TOKEN)은 바뀌지 않으므로 그대로 secret으로 둔다.
 *
 * 호출 비용이 있으므로(요청 여러 번) 브라우즈 화면 전체 기사가 아니라 "스크랩" 시점에만 사용한다.
 * @param {string} googleUrl
 * @param {{RSS_CACHE: KVNamespace, DECODE_PROXY_TOKEN?: string}} [env]
 */
export async function decodeGoogleNewsUrl(googleUrl, env = {}) {
  try {
    if (!googleUrl) return googleUrl;

    const url = new URL(googleUrl);
    if (!isGoogleNewsHost(url.hostname)) return googleUrl;

    const viaNas = await decodeViaNasProxy(googleUrl, env);
    if (viaNas) return normalizeUrl(viaNas.url);

    const gnArtId = extractGoogleNewsArticleId(url);
    if (!gnArtId) {
      console.log('[decodeGoogleNewsUrl] gn_art_id 추출 실패:', url.pathname);
    }

    const viaBatchExecute = gnArtId ? await decodeViaBatchExecute(gnArtId) : null;
    if (viaBatchExecute) return normalizeUrl(viaBatchExecute);

    const viaHtml = await decodeViaHtmlFallback(googleUrl, gnArtId);
    if (viaHtml) return normalizeUrl(viaHtml);

    const viaRedirect = await decodeViaHttpRedirect(googleUrl);
    if (viaRedirect) return normalizeUrl(viaRedirect);

    return googleUrl;
  } catch (err) {
    console.log('[decodeGoogleNewsUrl] 예외 발생:', String(err));
    return googleUrl;
  }
}

const DECODE_PROXY_URL_KV_KEY = 'system:decode_proxy_url';

/**
 * 대량 변환용: NAS 릴레이 한 번만 시도하고, 실패하면 null (Worker에서 구글로 직접 요청하는 폴백은
 * 어차피 차단돼 실패하면서 요청을 여러 번 써버리므로, 하루 수백 건을 처리하는 백그라운드 변환에선 생략).
 * @returns {Promise<string|null>} 원문 URL 또는 null
 */
export async function decodeGoogleNewsUrlViaNasOnly(googleUrl, env = {}) {
  return (await decodeGoogleNewsViaNasWithSummary(googleUrl, env, { withSummary: false }))?.url ?? null;
}

/**
 * 대량 변환 + 요약: NAS 릴레이에 원문 주소와 함께 기사 설명 문구(og:description)도 받아온다.
 * 구글 뉴스 RSS에는 요약이 없어서 이것이 기사 요약의 유일한 출처다.
 * 릴레이가 예전 버전이면 summary 없이 url만 온다 → summary ''.
 * @returns {Promise<{url:string, summary:string}|null>}
 */
export async function decodeGoogleNewsViaNasWithSummary(googleUrl, env = {}, { withSummary = true } = {}) {
  try {
    if (!googleUrl || !isGoogleNewsHost(new URL(googleUrl).hostname)) return null;
    const viaNas = await decodeViaNasProxy(googleUrl, env, { withSummary });
    if (!viaNas) return null;
    const normalized = normalizeUrl(viaNas.url);
    const host = new URL(normalized).hostname;
    // 릴레이가 가끔 기사 대신 언론사 아이콘 이미지 주소(lh3.googleusercontent.com/...=w16)를 돌려준다 → 실패로 처리
    if (isGoogleNewsHost(host) || isGoogleAssetHost(host)) return null;
    return { url: normalized, summary: cleanArticleSummary(viaNas.summary) };
  } catch {
    return null;
  }
}

/**
 * 일괄 변환 + 요약: NAS 릴레이의 POST /decode-batch에 링크 여러 개를 한 번에 보낸다 (외부 요청 1개로 여러 건).
 * 무료 플랜의 실행당 외부 요청 50개 제한 때문에 1건씩 물으면 하루 수집량을 못 따라가서 만들었다.
 * @returns {Promise<Array<{url:string, summary:string}|null>|'UNSUPPORTED'|null>}
 *   입력 순서대로 결과(실패한 건은 null). 릴레이가 일괄 변환을 모르는 예전 버전(404)이면 'UNSUPPORTED'
 *   → 호출한 쪽이 1건씩 변환으로 돌아간다. 그 밖의 실패(NAS·터널 장애 등)는 null → 시도 횟수를 올리지 않고 멈춘다.
 */
export async function decodeGoogleNewsBatchViaNas(googleUrls, env = {}, { timeoutMs = 90000 } = {}) {
  try {
    const proxyUrlRaw = env.RSS_CACHE ? await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY) : null;
    if (!proxyUrlRaw || !googleUrls.length) return null;
    const batchUrl = new URL(proxyUrlRaw);
    batchUrl.pathname = '/decode-batch';
    batchUrl.search = '';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(batchUrl.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {}),
        },
        body: JSON.stringify({ urls: googleUrls, summary: true }),
        signal: controller.signal,
      });
      if (!res.ok) {
        console.log('[decodeBatch] NAS 일괄 변환 실패, status:', res.status);
        return res.status === 404 ? 'UNSUPPORTED' : null;
      }
      const data = await res.json();
      if (!Array.isArray(data?.results) || data.results.length !== googleUrls.length) return null;
      return data.results.map((r) => {
        try {
          if (!r || typeof r.url !== 'string' || !r.url.startsWith('http')) return null;
          const normalized = normalizeUrl(r.url);
          const host = new URL(normalized).hostname;
          if (isGoogleNewsHost(host) || isGoogleAssetHost(host)) return null;
          return { url: normalized, summary: cleanArticleSummary(r.summary) };
        } catch {
          return null;
        }
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.log('[decodeBatch] NAS 일괄 변환 예외:', String(err));
    return null;
  }
}

/** 릴레이가 준 설명 문구 정리: 너무 짧거나 문자열이 아니면 버리고 300자로 자른다 */
export function cleanArticleSummary(raw) {
  if (typeof raw !== 'string') return '';
  // '[서울=뉴시스] 홍길동 기자 =' 같은 머리말을 떼고, 인사말·팟캐스트 소개 등은 버린다 (2026-12-07)
  const text = cleanLeadSummary(raw);
  if (text.length < 20) return '';
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** 기사 원문일 수 없는 구글 이미지/정적 파일 호스트 */
function isGoogleAssetHost(hostname) {
  return /(^|\.)(googleusercontent\.com|gstatic\.com|ggpht\.com)$/.test(hostname);
}

/** 0차 시도: NAS 등 가정용 IP에서 돌아가는 전용 릴레이 서버(nas-decode-server) 경유 */
async function decodeViaNasProxy(googleUrl, env, { withSummary = false } = {}) {
  try {
    const proxyUrlRaw = env.RSS_CACHE ? await env.RSS_CACHE.get(DECODE_PROXY_URL_KV_KEY) : null;
    if (!proxyUrlRaw) return null;

    const proxyUrl = new URL(proxyUrlRaw);
    proxyUrl.searchParams.set('url', googleUrl);
    if (withSummary) proxyUrl.searchParams.set('summary', '1');

    const controller = new AbortController();
    // 요약을 받을 때는 릴레이가 기사 페이지를 한 번 더 열므로(최대 6초) 여유를 더 준다
    const timer = setTimeout(() => controller.abort(), withSummary ? 15000 : 8000);
    try {
      const res = await fetch(proxyUrl.toString(), {
        headers: env.DECODE_PROXY_TOKEN ? { Authorization: `Bearer ${env.DECODE_PROXY_TOKEN}` } : {},
        signal: controller.signal,
      });
      if (!res.ok) {
        console.log('[decodeGoogleNewsUrl] NAS 프록시 실패, status:', res.status);
        return null;
      }
      const data = await res.json();
      if (data?.url && typeof data.url === 'string' && data.url.startsWith('http')) {
        console.log('[decodeGoogleNewsUrl] NAS 프록시 성공:', data.url);
        return { url: data.url, summary: data.summary };
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.log('[decodeGoogleNewsUrl] NAS 프록시 예외:', String(err));
    return null;
  }
}

function isGoogleNewsHost(hostname) {
  return hostname === 'news.google.com' || hostname === 'news.google.co.kr' || hostname.endsWith('.news.google.com');
}

function extractGoogleNewsArticleId(url) {
  const pathParts = url.pathname.split('/').filter(Boolean);

  for (let i = 0; i < pathParts.length - 1; i += 1) {
    if (pathParts[i] === 'articles' && pathParts[i + 1]) {
      return pathParts[i + 1];
    }
  }

  const fallback = pathParts[pathParts.length - 1];
  return fallback && !['rss', 'articles'].includes(fallback) ? fallback : null;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** 실제 RSS 수집(rss.js)에서 효과가 있었던 것과 동일한 브라우저 위장 헤더 */
const BROWSER_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
  'Accept-Encoding': 'gzip, deflate, br',
  Referer: 'https://www.google.com/',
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

/** 재시도 포함 fetch — 429/5xx면 최대 3번, 지수 백오프(0.5s, 1.5s)로 재시도 */
async function fetchWithRetry(url, options, maxAttempts = 3) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(url, options);
    if (res.ok) return res;
    lastRes = res;
    if (!RETRYABLE_STATUS.has(res.status) || attempt === maxAttempts) return res;
    console.log(`[decodeGoogleNewsUrl] status ${res.status}, ${attempt}번째 시도 실패 — 재시도`);
    await sleep(500 * Math.pow(3, attempt - 1));
  }
  return lastRes;
}

/** 1차 시도: 구글 내부 batchexecute API */
async function decodeViaBatchExecute(gnArtId) {
  // 1) 기사 페이지에서 서명(signature)/타임스탬프 추출
  const paramsRes = await fetchWithRetry(`https://news.google.com/rss/articles/${gnArtId}`, {
    headers: BROWSER_HEADERS,
  });
  if (!paramsRes.ok) {
    console.log('[decodeGoogleNewsUrl] 1단계 실패, status:', paramsRes.status);
    return null;
  }
  const html = await paramsRes.text();

  const sigMatch = html.match(/data-n-a-sg="([^"]+)"/);
  const tsMatch = html.match(/data-n-a-ts="([^"]+)"/);
  if (!sigMatch || !tsMatch) {
    console.log('[decodeGoogleNewsUrl] signature/timestamp 못 찾음. html 길이:', html.length);
    return null;
  }
  const signature = sigMatch[1];
  const timestamp = tsMatch[1];

  // 2) 구글 내부 batchexecute API 호출해서 실제 URL 요청
  const innerReq =
    '["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,null,null,null,null,0,1],' +
    `"X","X",1,[1,1,1],1,1,null,0,0,null,0],"${gnArtId}",${timestamp},"${signature}"]`;
  const payload = [[['Fbv4je', innerReq]]];
  const body = 'f.req=' + encodeURIComponent(JSON.stringify(payload));

  const execRes = await fetchWithRetry('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
    method: 'POST',
    headers: {
      ...BROWSER_HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body,
  });
  if (!execRes.ok) {
    console.log('[decodeGoogleNewsUrl] 2단계 실패, status:', execRes.status);
    return null;
  }

  const text = await execRes.text();
  const decodedUrl = parseBatchExecuteResponse(text);
  if (decodedUrl && decodedUrl.startsWith('http')) {
    console.log('[decodeGoogleNewsUrl] batchexecute 성공:', decodedUrl);
    return decodedUrl;
  }
  console.log('[decodeGoogleNewsUrl] 응답 파싱 실패. 응답 앞부분:', text.slice(0, 200));
  return null;
}

/** 2차 폴백: 그냥 HTTP 리다이렉트를 따라가서 최종 도착지를 본다 (가끔 통함) */
async function decodeViaHtmlFallback(googleUrl, gnArtId) {
  const targetUrl = gnArtId ? `https://news.google.com/rss/articles/${gnArtId}` : googleUrl;

  try {
    const res = await fetchWithRetry(targetUrl, {
      headers: BROWSER_HEADERS,
    });
    if (!res.ok) return null;

    const html = await res.text();
    const urls = extractCandidateUrlsFromHtml(html);
    for (const candidate of urls) {
      if (candidate.startsWith('http') && !isGoogleNewsHost(new URL(candidate).hostname)) {
        console.log('[decodeGoogleNewsUrl] HTML fallback 성공:', candidate);
        return candidate;
      }
    }
    return null;
  } catch (err) {
    console.log('[decodeGoogleNewsUrl] HTML fallback 실패:', String(err));
    return null;
  }
}

async function decodeViaHttpRedirect(googleUrl) {
  try {
    const res = await fetch(googleUrl, {
      headers: BROWSER_HEADERS,
      redirect: 'manual',
    });

    const location = res.headers.get('location');
    if (location) {
      const resolved = new URL(location, googleUrl).toString();
      if (!isGoogleNewsHost(new URL(resolved).hostname)) {
        console.log('[decodeGoogleNewsUrl] HTTP 리다이렉트 폴백 성공:', resolved);
        return resolved;
      }
    }

    if (res.url && !isGoogleNewsHost(new URL(res.url).hostname)) {
      console.log('[decodeGoogleNewsUrl] HTTP 리다이렉트 폴백 성공:', res.url);
      return res.url;
    }
    return null;
  } catch (err) {
    console.log('[decodeGoogleNewsUrl] 리다이렉트 폴백 실패:', String(err));
    return null;
  }
}

function extractCandidateUrlsFromHtml(html) {
  const candidates = [];
  const seen = new Set();
  const patterns = [
    /<meta[^>]+property=["']og:url["'][^>]+content=["']([^"']+)["']/gi,
    /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:url["']/gi,
    /(?:data-url|href)=["']([^"']+)["']/gi,
  ];

  for (const pattern of patterns) {
    for (const match of html.matchAll(pattern)) {
      const rawValue = match[1];
      if (!rawValue) continue;
      const decoded = decodeHtmlEntities(rawValue).trim();
      if (!decoded.startsWith('http')) continue;
      if (!seen.has(decoded)) {
        seen.add(decoded);
        candidates.push(decoded);
      }
    }
  }

  return candidates;
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/** 추적용 쿼리 파라미터(utm_* 등)를 제거해서 URL을 정규화 */
const TRACKING_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'oc',
];

function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const param of TRACKING_PARAMS) {
      u.searchParams.delete(param);
    }
    // 트레일링 슬래시 통일 (루트 경로 제외)
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return rawUrl; // 파싱 자체가 안 되면 원본 그대로 (안전)
  }
}

/** batchexecute 응답(특유의 이중 JSON 포맷)에서 실제 URL만 뽑아낸다 */
function parseBatchExecuteResponse(text) {
  try {
    const parts = text.split('\n\n');
    if (parts.length < 2) return null;
    const outer = JSON.parse(parts[1]);

    for (const entry of outer) {
      if (!Array.isArray(entry) || typeof entry[2] !== 'string') continue;
      try {
        const inner = JSON.parse(entry[2]);
        if (Array.isArray(inner) && inner[0] === 'garturlres' && typeof inner[1] === 'string') {
          return inner[1];
        }
      } catch {
        // 이 entry는 JSON이 아니거나 형식이 다름 - 다음 entry 계속 탐색
      }
    }
    return null;
  } catch {
    return null;
  }
}
