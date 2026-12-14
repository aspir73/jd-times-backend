/**
 * 구글 뉴스 리다이렉트 링크(news.google.com/rss/articles/...)를 원본 기사 URL로 디코딩하는
 * 전용 릴레이 서버. NAS 등 가정용 IP에서 이 서버를 돌린다.
 *
 * 배경: Cloudflare Workers의 IP 대역에서 news.google.com에 요청을 보내면 구글이 503으로
 * 차단한다(실측 확인 — 같은 요청을 일반 IP에서 보내면 정상 응답함). 그래서 백엔드(Worker)가
 * 직접 구글에 묻는 대신, 가정용 IP를 쓰는 이 서버에게 "이 링크 원본이 뭐야?"라고 대신 물어보게
 * 한다.
 *
 * 보안: 아무 URL이나 중계하는 범용 프록시가 되지 않도록 news.google.com 계열 호스트만 허용하고,
 * 토큰 인증을 요구한다. 외부(Cloudflare Tunnel 등)에 노출해도 이 두 가지 제약 덕분에
 * SSRF/오픈 릴레이로 악용되기 어렵다.
 *
 * 추가 기능: /decode?url=...&summary=1 이면 원문 기사 페이지의 설명 문구(og:description)도
 * {url, summary}로 함께 돌려준다 (구글 뉴스 RSS에는 요약이 없어서).
 *
 * 일괄 변환: POST /decode-batch  본문 {"urls": [...최대 20개], "summary": true}
 *   → {"results": [{"url": 원문|null, "summary"?: 설명}, ...]} (요청 순서 그대로).
 * 구글 뉴스 RSS 일괄 수집: POST /rss-google-batch  본문 {"urls": [...news.google.com/rss 주소 최대 20개]}
 *   → {"results": [{ok, xml} | {ok:false, error}]} (요청 순서 그대로, 검색 피드는 안 쓰는 태그를 뺀 원본 XML).
 * 외신 RSS 일괄 수집: POST /rss-batch  본문 {"urls": [...허용 도메인 매체 RSS 최대 20개]}
 *   → {"results": [{url, ok, items:[{title, link, pubDate, summary}]}]} (NAS가 RSS/Atom을 해석해 최근 48시간·30건만)
 *   클리앙 '새로운소식' 게시판(https://www.clien.net/service/board/news)은 RSS가 없어 목록 HTML을 해석한다
 *   (3시간에 한 번만 실제로 받고 그 사이엔 저장해 둔 목록, 403이면 12시간 쉼).
 *
 *   Worker 무료 플랜은 실행당 외부 요청 50개 제한이라 1건씩 물으면 하루 수집량을 못 따라간다(2026-12-04 실측 원문 63%).
 *   요청 1번에 여러 건을 묶어 용량을 늘린다. 구글에 한꺼번에 몰리지 않도록 동시에 BATCH_CONCURRENCY건씩만 처리한다.
 *
 * 실행: DECODE_TOKEN=원하는비밀값 node server.js
 * 환경변수:
 *   - DECODE_TOKEN (필수) — Worker가 보내는 Authorization: Bearer 값과 대조
 *   - PORT (선택, 기본 8787)
 */

import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import { createHash, timingSafeEqual } from 'node:crypto';

const TOKEN = process.env.DECODE_TOKEN;
const PORT = Number(process.env.PORT) || 8787;

// node --test(테스트)에서 import할 때만 서버를 띄우지 않는다.
// 주의: argv[1]로 "직접 실행"을 판별하면 안 된다 — pm2는 자기 래퍼로 실행해서 argv[1]이 server.js가 아니다
// (2026-12-03 그렇게 했다가 릴레이가 포트를 안 열어 변환이 멈춘 적 있음).
const IS_MAIN = !process.env.NODE_TEST_CONTEXT;

if (IS_MAIN && !TOKEN) {
  console.error('DECODE_TOKEN 환경변수가 필요합니다. 예: DECODE_TOKEN=원하는비밀값 node server.js');
  process.exit(1);
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const BROWSER_HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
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
const REQUEST_TIMEOUT_MS = 10000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(url, options, maxAttempts = 3) {
  let lastRes = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetchWithTimeout(url, options);
    if (res.ok) return res;
    lastRes = res;
    if (!RETRYABLE_STATUS.has(res.status) || attempt === maxAttempts) return res;
    await sleep(500 * Math.pow(3, attempt - 1));
  }
  return lastRes;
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

function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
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

const TRACKING_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid', 'oc'];

function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const param of TRACKING_PARAMS) u.searchParams.delete(param);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.toString();
  } catch {
    return rawUrl;
  }
}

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

/** 1차 시도: 구글 내부 batchexecute API (서명/타임스탬프 추출 후 실제 URL 조회) */
async function decodeViaBatchExecute(gnArtId) {
  const paramsRes = await fetchWithRetry(`https://news.google.com/rss/articles/${gnArtId}`, {
    headers: BROWSER_HEADERS,
  });
  if (!paramsRes.ok) {
    console.log(`[decode] 1단계 실패, status: ${paramsRes.status}`);
    return null;
  }
  const html = await paramsRes.text();

  const sigMatch = html.match(/data-n-a-sg="([^"]+)"/);
  const tsMatch = html.match(/data-n-a-ts="([^"]+)"/);
  if (!sigMatch || !tsMatch) {
    console.log(`[decode] signature/timestamp 못 찾음. html 길이: ${html.length}`);
    return null;
  }
  const signature = sigMatch[1];
  const timestamp = tsMatch[1];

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
    console.log(`[decode] 2단계 실패, status: ${execRes.status}`);
    return null;
  }

  const text = await execRes.text();
  const decodedUrl = parseBatchExecuteResponse(text);
  if (decodedUrl && decodedUrl.startsWith('http')) return decodedUrl;
  console.log(`[decode] 응답 파싱 실패. 앞부분: ${text.slice(0, 200)}`);
  return null;
}

/** 2차 폴백: 기사 페이지 HTML에서 og:url 등 원문 후보 링크를 뽑아본다 */
async function decodeViaHtmlFallback(googleUrl, gnArtId) {
  const targetUrl = gnArtId ? `https://news.google.com/rss/articles/${gnArtId}` : googleUrl;
  try {
    const res = await fetchWithRetry(targetUrl, { headers: BROWSER_HEADERS });
    if (!res.ok) return null;
    const html = await res.text();
    for (const candidate of extractCandidateUrlsFromHtml(html)) {
      if (candidate.startsWith('http') && !isGoogleNewsHost(new URL(candidate).hostname)) {
        return candidate;
      }
    }
    return null;
  } catch (err) {
    console.log(`[decode] HTML fallback 실패: ${String(err)}`);
    return null;
  }
}

/** 3차 폴백: 그냥 HTTP 리다이렉트를 따라가서 최종 도착지를 본다 */
async function decodeViaHttpRedirect(googleUrl) {
  try {
    const res = await fetchWithTimeout(googleUrl, { headers: BROWSER_HEADERS, redirect: 'manual' });
    const location = res.headers.get('location');
    if (location) {
      const resolved = new URL(location, googleUrl).toString();
      if (!isGoogleNewsHost(new URL(resolved).hostname)) return resolved;
    }
    if (res.url && !isGoogleNewsHost(new URL(res.url).hostname)) return res.url;
    return null;
  } catch (err) {
    console.log(`[decode] 리다이렉트 폴백 실패: ${String(err)}`);
    return null;
  }
}

async function decodeGoogleNewsUrl(googleUrl) {
  const url = new URL(googleUrl);
  if (!isGoogleNewsHost(url.hostname)) {
    throw Object.assign(new Error('NOT_A_GOOGLE_NEWS_URL'), { status: 400 });
  }

  const gnArtId = extractGoogleNewsArticleId(url);

  const viaBatchExecute = gnArtId ? await decodeViaBatchExecute(gnArtId) : null;
  if (viaBatchExecute) return normalizeUrl(viaBatchExecute);

  const viaHtml = await decodeViaHtmlFallback(googleUrl, gnArtId);
  if (viaHtml) return normalizeUrl(viaHtml);

  const viaRedirect = await decodeViaHttpRedirect(googleUrl);
  if (viaRedirect) return normalizeUrl(viaRedirect);

  return null;
}

// ───────────────────────── 기사 요약(설명 문구) 가져오기 ─────────────────────────
// 구글 뉴스 RSS에는 요약이 없어서(제목+언론사명뿐), 원문 주소를 알아낸 김에 기사 페이지의
// og:description / description 메타 태그(보통 기사 첫 1~2문장)를 읽어 함께 돌려준다.
// 원문 주소는 구글이 알려준 임의의 주소이므로, 이 서버가 내부망(NAS·공유기 등)을 찌르는 통로가 되지
// 않도록 공인 IP로만 요청하고, 리다이렉트도 직접 따라가며 매번 같은 검사를 한다.

const SUMMARY_TIMEOUT_MS = 6000;
const SUMMARY_MAX_BYTES = 512 * 1024; // 메타 태그는 <head>에 있으므로 앞부분만 읽는다
const SUMMARY_MAX_CHARS = 300;
const MAX_REDIRECTS = 3;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateIp(v6.slice(7));
  return v6 === '::' || v6 === '::1' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

async function assertPublicHttpUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('BAD_PROTOCOL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('PRIVATE_ADDRESS');
  return u;
}

function decodeAllEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** <head> 안의 설명 메타 태그 값 (og:description → description → twitter:description 순) */
export function extractDescription(html) {
  const head = html.slice(0, html.search(/<\/head>/i) > 0 ? html.search(/<\/head>/i) : 200000);
  for (const key of ['og:description', 'description', 'twitter:description']) {
    const k = key.replace(':', '\\:');
    const patterns = [
      new RegExp(`<meta[^>]+(?:property|name)=["']${k}["'][^>]*content=["']([^"']*)["']`, 'i'),
      new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${k}["']`, 'i'),
    ];
    for (const p of patterns) {
      const m = head.match(p);
      if (m && m[1]) {
        const text = decodeAllEntities(m[1]).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (text.length >= 20) return text.length > SUMMARY_MAX_CHARS ? `${text.slice(0, SUMMARY_MAX_CHARS)}…` : text;
      }
    }
  }
  return '';
}

/** 응답 바이트의 문자 인코딩 (국내 언론사 중 EUC-KR 사이트가 아직 있다) */
function detectCharset(contentType, bytes) {
  const fromHeader = /charset=([\w-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1].toLowerCase();
  const head = Buffer.from(bytes.slice(0, 4096)).toString('latin1');
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head);
  return fromMeta ? fromMeta[1].toLowerCase() : 'utf-8';
}

async function readLimited(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < SUMMARY_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

async function fetchArticleSummary(articleUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUMMARY_TIMEOUT_MS);
  try {
    let current = articleUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertPublicHttpUrl(current);
      const res = await fetch(current, {
        headers: { ...BROWSER_HEADERS, 'Sec-Fetch-Site': 'cross-site' },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString();
        continue;
      }
      if (!res.ok || !/html/i.test(res.headers.get('content-type') || '')) return '';
      const bytes = await readLimited(res);
      let html;
      try {
        html = new TextDecoder(detectCharset(res.headers.get('content-type'), bytes)).decode(bytes);
      } catch {
        html = new TextDecoder('utf-8').decode(bytes); // 이 Node 빌드가 모르는 인코딩
      }
      const summary = extractDescription(html);
      // 인코딩을 잘못 읽어 깨진 글자(�)가 많으면 버린다
      return (summary.match(/�/g) || []).length > 3 ? '' : summary;
    }
    return '';
  } catch (err) {
    console.log(`[summary] 실패 (${articleUrl}): ${String(err.message || err)}`);
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/** 열린 프록시가 되지 않도록 https://news.google.com/rss/... 주소만 허용한다. 아니면 null */
function parseGoogleNewsRssUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.hostname !== 'news.google.com' || !u.pathname.startsWith('/rss')) return null;
    return u.toString();
  } catch {
    return null;
  }
}

// 구글 뉴스 검색 피드의 <description>(제목+언론사 반복)과 <guid>(link와 같은 긴 문자열)는 Worker가 쓰지 않는다.
// 묶음 응답에서 빼서 전송량과 Worker의 해석 시간(CPU 10ms 한도)을 줄인다.
export function slimGoogleNewsXml(rssUrl, xml) {
  let search = false;
  try {
    search = new URL(rssUrl).pathname.startsWith('/rss/search');
  } catch {}
  return search ? xml.replace(/<(description|guid)\b[^>]*>[\s\S]*?<\/\1>/g, '') : xml;
}

async function fetchGoogleNewsRss(rawUrl) {
  const target = parseGoogleNewsRssUrl(rawUrl);
  if (!target) return { ok: false, error: 'ONLY_GOOGLE_NEWS_RSS_ALLOWED' };
  try {
    const upstream = await fetchWithRetry(target, { headers: BROWSER_HEADERS }, 2);
    if (!upstream.ok) return { ok: false, error: `HTTP_${upstream.status}` };
    const xml = await upstream.text();
    if (!/<rss[\s>]/.test(xml.slice(0, 500))) return { ok: false, error: 'NOT_A_FEED' };
    return { ok: true, xml: slimGoogleNewsXml(target, xml) };
  } catch (err) {
    return { ok: false, error: String(err.message || err).slice(0, 120) };
  }
}

const BATCH_MAX_URLS = 20;
const BATCH_CONCURRENCY = 5;
const BATCH_MAX_BODY_BYTES = 64 * 1024;

/** 한 건 변환(+요약). 실패하면 {url: null} — 한 건 실패가 묶음 전체를 망치지 않게 예외를 삼킨다 */
async function decodeOne(rawUrl, withSummary) {
  try {
    const resolvedUrl = await decodeGoogleNewsUrl(String(rawUrl));
    if (!resolvedUrl) return { url: null };
    return withSummary ? { url: resolvedUrl, summary: await fetchArticleSummary(resolvedUrl) } : { url: resolvedUrl };
  } catch (err) {
    console.log(`[decode-batch] 실패 (${String(rawUrl).slice(0, 80)}): ${String(err.message || err)}`);
    return { url: null };
  }
}

/** items를 동시에 limit개씩 worker로 처리, 결과는 입력 순서대로 */
export async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/** 일괄 변환 요청 본문 검사: {urls: string[] (1~20개), summary?: boolean}. 잘못되면 null */
export function parseBatchBody(text) {
  try {
    const body = JSON.parse(text);
    if (!body || !Array.isArray(body.urls) || body.urls.length === 0 || body.urls.length > BATCH_MAX_URLS) return null;
    if (!body.urls.every((u) => typeof u === 'string' && u.length < 2048)) return null;
    return { urls: body.urls, summary: body.summary === true };
  } catch {
    return null;
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('BODY_TOO_LARGE'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** SHA-256으로 길이를 고정시킨 뒤 timingSafeEqual로 비교 — 토큰 길이/내용에 따른 타이밍 사이드채널 방지 */
function checkAuth(req) {
  const header = req.headers['authorization'] || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = createHash('sha256').update(token).digest();
  const b = createHash('sha256').update(TOKEN).digest();
  return timingSafeEqual(a, b);
}

// ───────────────────────── 외신 매체 RSS 일괄 수집 (/rss-batch) ─────────────────────────
// 외신 매체(The Verge, TechCrunch 등) 자체 RSS를 여러 개 한꺼번에 받아, 해석까지 해서 필요한 항목만 돌려준다.
// - Worker 무료 플랜은 실행당 외부 요청 50개 제한이라 매체마다 요청하면 한도를 넘는다 → 요청 1번에 묶는다.
// - 매체 RSS는 크고(본문 포함, 최대 100건) Worker의 CPU 10ms 한도로는 해석이 부담스럽다 → NAS가 해석해서
//   최근 OUTLET_MAX_AGE_HOURS 안의 항목만, 피드당 OUTLET_MAX_ITEMS건, 요약은 OUTLET_SUMMARY_CHARS자로 줄여 보낸다.
// - 일부 매체는 Cloudflare(Worker) IP의 요청을 막지만 가정용 IP + 브라우저 헤더로는 받아진다(2026-12-05 실측).
// 열린 프록시가 되지 않도록 아래 도메인(과 그 하위 도메인)만 허용하고, 리다이렉트도 직접 따라가며 매번 검사한다.
const OUTLET_RSS_DOMAINS = [
  'bloomberg.com', 'techcrunch.com', 'theverge.com', 'zdnet.com', 'wired.com',
  'macrumors.com', '9to5mac.com', 'appleinsider.com', 'macworld.com',
  'the-ambient.com', 'staceyoniot.com', 'aibusiness.com', 'the-decoder.com',
  'infoworld.com', 'cloudcomputing-news.net', 'darkreading.com', 'thehackernews.com', 'feedburner.com',
  'samsung.com',
  'wishket.com', // 요즘IT (yozm.wishket.com) — 2026-12-05 IT 커뮤니티 피드
  'it.chosun.com', // IT조선 전체기사 RSS (2026-12-13)
  'etnews.com', // 전자신문 '오늘의 뉴스' RSS (2026-12-14)
  'dailysecu.com', // 데일리시큐 전체기사 RSS (2026-12-14)
  'clien.net', // 게시판 목록 HTML만 (CLIEN_NEWS_BOARD_URL) — 아래 클리앙 처리 참고
];
const OUTLET_BATCH_MAX_URLS = 20;
const OUTLET_CONCURRENCY = 5;
const OUTLET_TIMEOUT_MS = 12000;
const OUTLET_MAX_BYTES = 3 * 1024 * 1024;
const OUTLET_MAX_ITEMS = 30;
const OUTLET_MAX_AGE_HOURS = 48;
const OUTLET_SUMMARY_CHARS = 300;

export function isAllowedOutletUrl(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    return OUTLET_RSS_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

function feedText(raw) {
  if (!raw) return '';
  const unwrapped = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // 엔티티를 먼저 풀어야 '&lt;p&gt;'로 이스케이프된 HTML 태그도 지워진다
  const stripped = decodeAllEntities(unwrapped)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  // 이스케이프된 HTML 안의 기호는 두 번 감싸여 있다('&amp;amp;') → 태그를 지운 뒤 한 번 더 푼다
  return decodeAllEntities(stripped).replace(/\s+/g, ' ').trim();
}

function firstTag(block, names) {
  for (const name of names) {
    const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
    if (m && m[1].trim()) return m[1];
  }
  return '';
}

function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  const pick = links.find((a) => /rel=["']alternate["']/i.test(a)) || links.find((a) => !/rel=/i.test(a)) || links[0];
  const href = pick && pick.match(/href=["']([^"']+)["']/i);
  return href ? decodeAllEntities(href[1]).trim() : '';
}

/**
 * RSS(<item>)·Atom(<entry>) 둘 다 해석. 최근 maxAgeHours 안의 항목만(날짜를 모르면 포함), 최신순 maxItems건.
 * @returns {Array<{title:string, link:string, pubDate:string, summary:string}>}
 */
export function parseOutletFeed(xml, { now = Date.now(), maxItems = OUTLET_MAX_ITEMS, maxAgeHours = OUTLET_MAX_AGE_HOURS } = {}) {
  const isAtom = !/<item[\s>]/i.test(xml) && /<entry[\s>]/i.test(xml);
  const blocks = isAtom ? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [] : xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || [];
  const items = [];
  for (const block of blocks) {
    const title = feedText(firstTag(block, ['title']));
    const link = isAtom ? atomLink(block) : feedText(firstTag(block, ['link'])) || feedText(firstTag(block, ['guid']));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    const dateRaw = feedText(firstTag(block, isAtom ? ['published', 'updated'] : ['pubDate', 'dc:date', 'published', 'updated']));
    // 시간대 없는 'YYYY-MM-DD HH:mm:ss'(IT조선)는 한국 시간
    const ms = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d(:\d\d)?$/.test(dateRaw) ? `${dateRaw.replace(' ', 'T')}+09:00` : dateRaw);
    if (Number.isFinite(ms) && now - ms > maxAgeHours * 3600 * 1000) continue;
    let summary = feedText(firstTag(block, isAtom ? ['summary', 'content'] : ['description', 'content:encoded', 'summary']));
    if (summary.length > OUTLET_SUMMARY_CHARS) summary = `${summary.slice(0, OUTLET_SUMMARY_CHARS)}…`;
    items.push({ title, link, pubDate: Number.isFinite(ms) ? new Date(ms).toISOString() : '', summary, _ms: Number.isFinite(ms) ? ms : 0 });
  }
  return items
    .sort((a, b) => b._ms - a._ms)
    .slice(0, maxItems)
    .map(({ _ms, ...rest }) => rest);
}

// ───────── 클리앙 '새로운소식' 게시판 (2026-12-05) ─────────
// 클리앙은 RSS가 없어 게시판 첫 페이지(글 약 30개, 하루 수십 건)를 해석한다.
// 클리앙은 잦은 접속·해외 IP를 403으로 막으므로(2026-12-05 PC IP가 몇 번의 확인 접속만으로 막혔다)
// 실제 접속은 CLIEN_MIN_INTERVAL_MS에 한 번만 하고, 그 사이 요청엔 저장해 둔 목록을 준다. 403이면 CLIEN_BLOCK_BACKOFF_MS 동안 쉰다.
// robots.txt는 /service/board/ 를 허용한다(쿼리 붙은 주소는 금지 → 쿼리 없는 주소만 받는다).
export const CLIEN_NEWS_BOARD_URL = 'https://www.clien.net/service/board/news';
const CLIEN_MIN_INTERVAL_MS = 3 * 3600 * 1000;
const CLIEN_BLOCK_BACKOFF_MS = 12 * 3600 * 1000;
const clienCache = { items: null, fetchedAt: 0, blockedUntil: 0 };

export function isClienBoardUrl(raw) {
  try {
    const u = new URL(raw);
    return u.hostname === 'www.clien.net' && u.pathname.replace(/\/$/, '') === '/service/board/news' && !u.search;
  } catch {
    return false;
  }
}

/**
 * 게시판 목록 HTML → 글 목록. 공지·홍보·차단 글(list_item notice/hongbo/blocked)과 [루머] 글은 뺀다.
 * 올린 시각은 KST('YYYY-MM-DD HH:mm:ss')라 +09:00으로 해석한다. 목록엔 본문이 없어 summary는 빈 값.
 */
export function parseClienBoard(html, { now = Date.now(), maxItems = OUTLET_MAX_ITEMS, maxAgeHours = OUTLET_MAX_AGE_HOURS } = {}) {
  const items = [];
  for (const row of html.split(/class="list_item symph_row\b/).slice(1)) {
    const href = row.match(/class="list_subject"[^>]*href="(\/service\/board\/news\/(\d+))[^"]*"/);
    const titleRaw = row.match(/data-role="list-title-text"[^>]*title="([^"]*)"/);
    if (!href || !titleRaw) continue;
    const title = decodeAllEntities(titleRaw[1]).replace(/\s+/g, ' ').trim();
    if (!title || /^\[루머\]/.test(title)) continue;
    const ts = row.match(/class="timestamp">\s*(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/);
    const ms = ts ? Date.parse(`${ts[1]}T${ts[2]}+09:00`) : NaN;
    if (Number.isFinite(ms) && now - ms > maxAgeHours * 3600 * 1000) continue;
    items.push({
      title,
      link: `https://www.clien.net/service/board/news/${href[2]}`,
      pubDate: Number.isFinite(ms) ? new Date(ms).toISOString() : '',
      summary: '',
    });
  }
  return items.slice(0, maxItems);
}

async function fetchClienBoard(rawUrl, now = Date.now()) {
  const cached = () => ({ url: rawUrl, ok: true, items: clienCache.items, cached: true });
  if (now < clienCache.blockedUntil) return clienCache.items ? cached() : { url: rawUrl, ok: false, error: 'CLIEN_BACKOFF' };
  if (clienCache.items && now - clienCache.fetchedAt < CLIEN_MIN_INTERVAL_MS) return cached();
  try {
    const res = await fetchWithTimeout(CLIEN_NEWS_BOARD_URL, { headers: BROWSER_HEADERS, redirect: 'manual' });
    if (!res.ok) {
      if (res.status === 403 || res.status === 429) clienCache.blockedUntil = now + CLIEN_BLOCK_BACKOFF_MS;
      // 실패한 시각도 기록해 다음 접속은 다시 3시간 뒤에 (실패 직후 연달아 두드리지 않게)
      clienCache.fetchedAt = now;
      console.log(`[clien] HTTP ${res.status}${res.status === 403 ? ' — 12시간 쉼' : ''}`);
      return clienCache.items ? cached() : { url: rawUrl, ok: false, status: res.status, error: `HTTP_${res.status}` };
    }
    const html = await res.text();
    const items = parseClienBoard(html, { now });
    clienCache.fetchedAt = now;
    if (!items.length && !/list_item symph_row/.test(html)) {
      console.log('[clien] 게시판 목록을 찾지 못함 (페이지 구조 변경?)');
      return clienCache.items ? cached() : { url: rawUrl, ok: false, error: 'CLIEN_PARSE_FAILED' };
    }
    clienCache.items = items;
    console.log(`[clien] 게시판 ${items.length}건`);
    return { url: rawUrl, ok: true, items };
  } catch (err) {
    clienCache.fetchedAt = now;
    return clienCache.items ? cached() : { url: rawUrl, ok: false, error: String(err.message || err).slice(0, 120) };
  }
}

// ───────── 매일경제 IT(테크·과학) 인기뉴스 (2026-12-13) ─────────
// 매일경제 RSS에는 IT 분야가 없어 '많이 본 기사' 페이지의 1~10위를 읽는다. 목록엔 발행 시각·요약이 없어
// 처음 보는 기사만 본문 페이지의 meta(발행 시각·소개 문구)를 한 번 읽고 기억한다. 전문은 저장하지 않는다.
export const MK_IT_RANKING_URL = 'https://www.mk.co.kr/news/ranking/it';
const MK_TOP_N = 10;
const mkMeta = new Map(); // 기사 주소 → {pubDate, summary}

export function isMkRankingUrl(raw) {
  try {
    const u = new URL(raw);
    return u.hostname === 'www.mk.co.kr' && u.pathname.replace(/\/$/, '') === '/news/ranking/it' && !u.search;
  } catch {
    return false;
  }
}

/** 인기뉴스 페이지 HTML → 순위순 [{title, link}] (테크·과학 1~maxItems위) */
export function parseMkRanking(html, { maxItems = MK_TOP_N } = {}) {
  const ranked = new Map(); // 순위 → {title, link}
  for (const [, attrs, inner] of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    if (!attrs.includes('data-section="인기뉴스"') || !attrs.includes('data-category_3depth="테크·과학"')) continue;
    const link = attrs.match(/href="(https:\/\/www\.mk\.co\.kr\/news\/[a-z-]+\/\d+)"/);
    const rank = Number(attrs.match(/data-idx="(\d+)"/)?.[1]);
    const title = feedText(inner.match(/<(span class="text"|h3 class="news_ttl")[^>]*>([\s\S]*?)<\/(?:span|h3)>/)?.[2] || '');
    if (link && title && rank >= 1 && rank <= maxItems) ranked.set(rank, { title, link: link[1] });
  }
  return [...ranked.keys()].sort((a, b) => a - b).map((r) => ranked.get(r));
}

/** 기사 페이지 HTML → {pubDate, summary} */
export function parseMkArticleMeta(html) {
  const meta = (name) => feedText(html.match(new RegExp(`<meta property="${name}" content="([^"]*)"`))?.[1] || '');
  const ms = Date.parse(meta('article:published_time'));
  let summary = meta('og:description');
  if (summary.length > OUTLET_SUMMARY_CHARS) summary = `${summary.slice(0, OUTLET_SUMMARY_CHARS)}…`;
  return { pubDate: Number.isFinite(ms) ? new Date(ms).toISOString() : '', summary };
}

async function fetchMkRanking(rawUrl) {
  try {
    const res = await fetchWithTimeout(MK_IT_RANKING_URL, { headers: BROWSER_HEADERS, redirect: 'manual' });
    if (!res.ok) return { url: rawUrl, ok: false, status: res.status, error: `HTTP_${res.status}` };
    const list = parseMkRanking(await res.text());
    if (!list.length) return { url: rawUrl, ok: false, error: 'MK_PARSE_FAILED' };
    const items = await mapWithConcurrency(list, 3, async (item) => {
      let meta = mkMeta.get(item.link);
      if (!meta) {
        try {
          const page = await fetchWithTimeout(item.link, { headers: BROWSER_HEADERS, redirect: 'manual' });
          if (page.ok) {
            meta = parseMkArticleMeta(await page.text());
            mkMeta.set(item.link, meta);
          }
        } catch {}
      }
      return { ...item, pubDate: meta?.pubDate || '', summary: meta?.summary || '' };
    });
    for (const link of mkMeta.keys()) if (!list.some((i) => i.link === link)) mkMeta.delete(link);
    return { url: rawUrl, ok: true, items };
  } catch (err) {
    return { url: rawUrl, ok: false, error: String(err.message || err).slice(0, 120) };
  }
}

/** 허용 도메인 매체 RSS 하나를 받아 해석. 실패해도 예외 대신 {ok:false} */
async function fetchOutletFeed(rawUrl) {
  if (isClienBoardUrl(rawUrl)) return fetchClienBoard(rawUrl);
  if (isMkRankingUrl(rawUrl)) return fetchMkRanking(rawUrl);
  if (!isAllowedOutletUrl(rawUrl)) return { url: rawUrl, ok: false, error: 'HOST_NOT_ALLOWED' };
  // clien.net은 위 게시판 주소만 받는다 (다른 클리앙 주소로 접속을 늘리지 않게)
  if (/(^|\.)clien\.net$/i.test(new URL(rawUrl).hostname)) return { url: rawUrl, ok: false, error: 'HOST_NOT_ALLOWED' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OUTLET_TIMEOUT_MS);
  try {
    let current = rawUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isAllowedOutletUrl(current)) return { url: rawUrl, ok: false, error: 'REDIRECT_NOT_ALLOWED' };
      await assertPublicHttpUrl(current);
      const res = await fetch(current, {
        headers: {
          ...BROWSER_HEADERS,
          Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
          'Sec-Fetch-Site': 'none',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).toString();
        continue;
      }
      if (!res.ok) return { url: rawUrl, ok: false, status: res.status, error: `HTTP_${res.status}` };
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < OUTLET_MAX_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
        total += value.length;
      }
      reader.cancel().catch(() => {});
      const xml = Buffer.concat(chunks).toString('utf8');
      if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(xml.slice(0, 3000))) return { url: rawUrl, ok: false, error: 'NOT_A_FEED' };
      return { url: rawUrl, ok: true, items: parseOutletFeed(xml) };
    }
    return { url: rawUrl, ok: false, error: 'TOO_MANY_REDIRECTS' };
  } catch (err) {
    return { url: rawUrl, ok: false, error: String(err.message || err).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

/** /rss-batch 요청 본문: {urls: string[] (1~20개)}. 잘못되면 null */
export function parseOutletBatchBody(text) {
  try {
    const body = JSON.parse(text);
    if (!body || !Array.isArray(body.urls) || body.urls.length === 0 || body.urls.length > OUTLET_BATCH_MAX_URLS) return null;
    if (!body.urls.every((u) => typeof u === 'string' && u.length < 2048)) return null;
    return { urls: body.urls };
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://localhost:${PORT}`);

  if (requestUrl.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // 구글 뉴스 RSS 대리 수집: 구글이 Worker(Cloudflare IP)와 rss2json의 RSS 요청까지 막을 때 가정용 IP로 받아 준다
  // 외신 매체 RSS 일괄 수집 — 허용 도메인만, 해석한 항목(JSON)으로 돌려준다
  if (requestUrl.pathname === '/rss-batch') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'POST_ONLY' }));
      return;
    }
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    try {
      const parsed = parseOutletBatchBody(await readBody(req, BATCH_MAX_BODY_BYTES));
      if (!parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'BAD_BATCH_BODY', maxUrls: OUTLET_BATCH_MAX_URLS }));
        return;
      }
      const started = Date.now();
      const results = await mapWithConcurrency(parsed.urls, OUTLET_CONCURRENCY, (u) => fetchOutletFeed(u));
      const failed = results.filter((r) => !r.ok);
      console.log(
        `[rss-batch] ${results.length - failed.length}/${results.length}개 성공, 항목 ${results.reduce((n, r) => n + (r.items?.length || 0), 0)}건, ${Date.now() - started}ms` +
          (failed.length ? ` 실패: ${failed.map((r) => `${new URL(r.url).hostname}(${r.error})`).join(', ')}` : '')
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
    } catch (err) {
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'RSS_BATCH_FAILED', detail: String(err.message || err) }));
    }
    return;
  }

  // 구글 뉴스 RSS 묶음 수집: Worker의 실행당 외부 요청 50개 한도 때문에 피드 여러 개를 요청 1번에 받는다
  if (requestUrl.pathname === '/rss-google-batch') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'POST_ONLY' }));
      return;
    }
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    try {
      const parsed = parseOutletBatchBody(await readBody(req, BATCH_MAX_BODY_BYTES));
      if (!parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'BAD_BATCH_BODY', maxUrls: OUTLET_BATCH_MAX_URLS }));
        return;
      }
      const started = Date.now();
      const results = await mapWithConcurrency(parsed.urls, BATCH_CONCURRENCY, (u) => fetchGoogleNewsRss(u));
      const failed = results.filter((r) => !r.ok);
      console.log(
        `[rss-google-batch] ${results.length - failed.length}/${results.length}개 성공, ${Date.now() - started}ms` +
          (failed.length ? ` 실패: ${failed.map((r) => r.error).join(', ')}` : '')
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
    } catch (err) {
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'RSS_BATCH_FAILED', detail: String(err.message || err) }));
    }
    return;
  }

  if (requestUrl.pathname === '/rss') {
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    const target = parseGoogleNewsRssUrl(requestUrl.searchParams.get('url'));
    if (!target) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'ONLY_GOOGLE_NEWS_RSS_ALLOWED' }));
      return;
    }
    try {
      const upstream = await fetchWithRetry(target, { headers: BROWSER_HEADERS }, 2);
      const body = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/xml; charset=utf-8' });
      res.end(body);
    } catch (err) {
      console.log(`[rss] 수집 실패: ${String(err)}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'RSS_FETCH_FAILED', detail: String(err.message || err) }));
    }
    return;
  }

  if (requestUrl.pathname === '/decode-batch') {
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'POST_ONLY' }));
      return;
    }
    if (!checkAuth(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    try {
      const parsed = parseBatchBody(await readBody(req, BATCH_MAX_BODY_BYTES));
      if (!parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'BAD_BATCH_BODY', maxUrls: BATCH_MAX_URLS }));
        return;
      }
      const started = Date.now();
      const results = await mapWithConcurrency(parsed.urls, BATCH_CONCURRENCY, (u) => decodeOne(u, parsed.summary));
      console.log(`[decode-batch] ${results.filter((r) => r.url).length}/${results.length}건 성공, ${Date.now() - started}ms`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results }));
    } catch (err) {
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'BATCH_FAILED', detail: String(err.message || err) }));
    }
    return;
  }

  if (requestUrl.pathname !== '/decode') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
    return;
  }

  if (!checkAuth(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
    return;
  }

  const target = requestUrl.searchParams.get('url');
  if (!target) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'MISSING_URL_PARAM' }));
    return;
  }

  try {
    const resolvedUrl = await decodeGoogleNewsUrl(target);
    if (!resolvedUrl) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ url: null }));
      return;
    }
    // summary=1이면 기사 페이지의 설명 문구도 함께 (실패해도 url은 그대로 돌려준다)
    const summary = requestUrl.searchParams.get('summary') === '1' ? await fetchArticleSummary(resolvedUrl) : undefined;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(summary === undefined ? { url: resolvedUrl } : { url: resolvedUrl, summary }));
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    console.log(`[decode] 요청 처리 실패: ${String(err)}`);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'DECODE_FAILED', detail: String(err.message || err) }));
  }
});

if (IS_MAIN) {
  server.listen(PORT, () => {
    console.log(`[decode-server] listening on :${PORT}`);
  });
}

export { fetchArticleSummary, isPrivateIp, parseGoogleNewsRssUrl };
