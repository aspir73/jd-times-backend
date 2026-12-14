/**
 * 기사 link를 고유 article_id(SHA-256 hex)로 변환.
 * Cloudflare Workers는 Web Crypto API(crypto.subtle)를 네이티브 지원.
 *
 * '?' 뒤는 추적 파라미터가 대부분이라 버린다. 다만 기사 번호가 '?' 뒤에 있는 주소는 그 값만 남긴다 —
 * 버리면 그 매체의 모든 기사가 같은 ID가 되어 첫 1건만 저장된다
 * (2026-12-14: GeekNews '?id=', IT조선 '?idxno='). 그 밖의 주소는 ID가 바뀌면 안 된다(읽음·북마크·스크랩이 ID로 연결).
 */
const ID_PARAMS = [
  { name: 'idxno' }, // 국내 언론사 CMS 공통 (articleView.html?idxno=…)
  { name: 'id', host: 'news.hada.io' },
];

export function articleIdKey(link) {
  const trimmed = (link || '').trim();
  const base = trimmed.split('?')[0].replace(/\/$/, '');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return base;
  }
  for (const { name, host } of ID_PARAMS) {
    if (host && url.hostname !== host) continue;
    const value = url.searchParams.get(name);
    if (value) return `${base}?${name}=${value}`;
  }
  return base;
}

export async function hashArticleId(link) {
  const data = new TextEncoder().encode(articleIdKey(link));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}
