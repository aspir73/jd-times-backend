/**
 * 일반 회원이 쓸 수 있는 기능 권한 (2026-12-15 사용자 요청: 어드민이 체크박스로 켜고 끔).
 * - KV 한 키에 저장한다(어드민이 바꿀 때만 쓰기 — 하루 KV 쓰기 한도에 영향 없음). 어드민은 항상 모든 기능을 쓴다.
 * - 읽기는 Worker 인스턴스마다 60초 메모리에 둬서 요청마다 KV를 읽지 않는다.
 */
export const PERMISSIONS_KEY = 'member_permissions:v1';

/** 기본값 = 2026-12-15 정한 일반 계정 기본 기능: 피드 추가·수정 X, 꼭 볼 기사 복사 X, 속보 알림 O, 스크랩 O */
export const PERMISSION_DEFS = [
  { key: 'feeds', label: '피드 추가·수정', default: false },
  { key: 'copyTop', label: '꼭 볼 기사 복사', default: false },
  { key: 'insights', label: '꼭 볼 기사 전략 인사이트', default: false },
  { key: 'breakingPush', label: '속보 알림', default: true },
  { key: 'scraps', label: '스크랩 · 스크랩 기사 관리', default: true },
];

export const DEFAULT_PERMISSIONS = Object.fromEntries(PERMISSION_DEFS.map((d) => [d.key, d.default]));
export const ALL_ALLOWED = Object.fromEntries(PERMISSION_DEFS.map((d) => [d.key, true]));

const TTL_MS = 60_000;
let memo = null; // { at, value }
export const resetPermissionsMemo = () => {
  memo = null;
};

/** 저장값에서 알려진 키만 불리언으로 읽고, 없으면 기본값 */
export function normalizePermissions(raw) {
  const out = { ...DEFAULT_PERMISSIONS };
  if (raw && typeof raw === 'object') {
    for (const d of PERMISSION_DEFS) if (typeof raw[d.key] === 'boolean') out[d.key] = raw[d.key];
  }
  return out;
}

/** 회원 권한 전체 (설정이 없거나 KV 읽기 실패 시 기본값) */
export async function getMemberPermissions(env, now = Date.now()) {
  if (memo && now - memo.at < TTL_MS) return memo.value;
  let stored = null;
  try {
    stored = env.RSS_CACHE ? await env.RSS_CACHE.get(PERMISSIONS_KEY, 'json') : null;
  } catch {
    // KV 오류 — 기본값
  }
  const value = normalizePermissions(stored);
  memo = { at: now, value };
  return value;
}

/** 이 사용자에게 적용되는 권한 (어드민은 전부 허용) */
export async function permissionsFor(env, user) {
  return user?.role === 'admin' ? { ...ALL_ALLOWED } : getMemberPermissions(env);
}

/** 어드민이 저장: body의 알려진 키(불리언)만 반영하고 나머지는 현재 값을 유지 */
export async function setMemberPermissions(env, body) {
  const current = await getMemberPermissions(env);
  const next = normalizePermissions({ ...current, ...(body && typeof body === 'object' ? body : {}) });
  await env.RSS_CACHE.put(PERMISSIONS_KEY, JSON.stringify(next));
  memo = { at: Date.now(), value: next };
  return next;
}
