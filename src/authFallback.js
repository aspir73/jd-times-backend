/**
 * D1이 막혔을 때(무료 읽기 한도 초과 등) 어드민이 대시보드를 계속 볼 수 있게 하는 대체 로그인 확인.
 *
 * 로그인 확인(getSessionUser)은 D1을 읽기 때문에 D1이 막히면 앱 전체가 잠긴다(2026-12-13 실제 발생).
 * 그래서 D1이 정상일 때 어드민 세션의 사용자 정보를 KV에 적어 두고, D1 조회가 "실패할 때만" 꺼내 쓴다.
 * - 어드민만 저장한다 (일반 회원 화면은 전부 D1 데이터라 로그인만 돼도 볼 것이 없고, 정지 처리한 회원이 통과하지 않게).
 * - 읽기 전용 경로(FALLBACK_PATHS의 GET)만 허용한다.
 * - KV 쓰기는 세션당 하루 1번 (계정 하루 1,000번 한도).
 */
import { sha256Hex, extractBearerToken } from './auth.js';

const PREFIX = 'auth_fallback:';
const REFRESH_MS = 24 * 60 * 60 * 1000;
const TTL_SECONDS = 14 * 24 * 60 * 60;

export const FALLBACK_PATHS = new Set([
  '/api/auth/me',
  '/api/admin/today-dashboard',
  '/api/admin/ceo-report',
  '/api/admin/breaking',
  '/api/admin/system-status',
]);

// 같은 Worker 인스턴스에서 매 요청 KV를 읽지 않도록 (토큰 해시 → 마지막 확인 시각)
const checked = new Map();
export const resetFallbackMemo = () => checked.clear();

/** 로그인 확인이 성공한 뒤 호출. 어드민이면 하루 1번 KV에 저장. 실패해도 요청에는 영향 없음 */
export async function saveFallbackUser(request, env, user, now = Date.now()) {
  if (!env.RSS_CACHE || user?.role !== 'admin' || user.status !== 'active') return false;
  const token = extractBearerToken(request);
  if (!token) return false;
  const key = PREFIX + (await sha256Hex(token));
  if (now - (checked.get(key) || 0) < REFRESH_MS) return false;
  checked.set(key, now);
  const stored = await env.RSS_CACHE.get(key, 'json');
  if (stored && now - (stored.savedAt || 0) < REFRESH_MS) return false;
  const { id, email, name, picture, role, status, created_at } = user;
  await env.RSS_CACHE.put(
    key,
    JSON.stringify({ savedAt: now, user: { id, email, name, picture, role, status, created_at } }),
    { expirationTtl: TTL_SECONDS }
  );
  return true;
}

/** D1 조회가 실패했을 때만 호출. 허용 경로가 아니거나 저장본이 없으면 null */
export async function getFallbackUser(request, env, pathname) {
  if (!env.RSS_CACHE || request.method !== 'GET' || !FALLBACK_PATHS.has(pathname)) return null;
  const token = extractBearerToken(request);
  if (!token) return null;
  const stored = await env.RSS_CACHE.get(PREFIX + (await sha256Hex(token)), 'json');
  const user = stored?.user;
  return user?.role === 'admin' && user.status === 'active' ? user : null;
}

/** 로그아웃: 저장본 삭제 (D1이 막혀 있어도 이 토큰으로는 더 못 들어오게) */
export async function deleteFallbackUser(request, env) {
  const token = extractBearerToken(request);
  if (!env.RSS_CACHE || !token) return;
  const key = PREFIX + (await sha256Hex(token));
  checked.delete(key);
  if (await env.RSS_CACHE.get(key)) await env.RSS_CACHE.delete(key);
}
