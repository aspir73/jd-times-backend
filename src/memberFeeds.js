/**
 * 일반 회원은 어드민이 설정한 피드의 뉴스만 본다 (2026-12-08 사용자 요청).
 * - 회원 화면의 피드 = 피드 주인(가장 먼저 만든 활성 어드민)의 구독 피드 중 '회원 공개'인 것. 어드민이 피드를 추가·수정하면 바로 반영.
 * - 회원은 피드를 추가·수정·삭제할 수 없다(API 403). 회원이 예전에 직접 등록한 피드는 DB에 남아 있지만 화면에 쓰지 않고 수집도 하지 않는다.
 * - 회원 공개 여부는 DB 구조를 바꾸지 않고 KV(MEMBER_HIDDEN_KEY)에 '회원에게 숨길 피드ID 목록'으로 둔다.
 *   그래서 어드민이 새로 추가한 피드는 기본으로 공개. 키가 아직 없으면 개인 피드(DEFAULT_HIDDEN_TITLES)만 숨긴다.
 * - 스크랩·북마크·읽음은 원래부터 계정별(user_article_status, picked_articles의 user_id)이라 그대로.
 */
import { getUserFeeds } from './db.js';

export const MEMBER_HIDDEN_KEY = 'member_hidden_feeds:v1';
// 어드민 개인용 피드 — 회원 공개 설정을 한 번도 안 했을 때의 기본 숨김
const DEFAULT_HIDDEN_TITLES = ['특별정비구역'];

/** 피드 주인 = 가장 먼저 만든 활성 어드민 */
export async function getFeedOwnerId(db) {
  const row = await db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active' ORDER BY id LIMIT 1").first();
  return row?.id ?? null;
}

/** 회원에게 숨길 피드ID 집합 */
export async function getHiddenFeedIds(env, ownerFeeds) {
  const stored = env.RSS_CACHE ? await env.RSS_CACHE.get(MEMBER_HIDDEN_KEY, 'json').catch(() => null) : null;
  if (Array.isArray(stored)) return new Set(stored.map(Number));
  return new Set((ownerFeeds || []).filter((f) => DEFAULT_HIDDEN_TITLES.includes(f.title)).map((f) => Number(f.id)));
}

/** 어드민: 피드 하나의 회원 공개 여부를 바꾼다 */
export async function setMemberVisible(env, feedId, visible) {
  const ownerId = await getFeedOwnerId(env.DB);
  const ownerFeeds = ownerId ? await getUserFeeds(env.DB, ownerId) : [];
  const hidden = await getHiddenFeedIds(env, ownerFeeds);
  const id = Number(feedId);
  if (visible) hidden.delete(id);
  else hidden.add(id);
  const ownerIds = new Set(ownerFeeds.map((f) => Number(f.id)));
  const next = [...hidden].filter((x) => ownerIds.has(x)); // 이미 없어진 피드는 정리
  await env.RSS_CACHE.put(MEMBER_HIDDEN_KEY, JSON.stringify(next));
  return { feedId: id, memberVisible: !hidden.has(id) };
}

/**
 * 이 사용자에게 보여 줄 피드 목록.
 * 어드민은 자기 구독 피드 전부(+ 각 피드의 memberVisible 표시), 회원은 피드 주인의 회원 공개 피드.
 */
export async function getVisibleFeeds(env, user, category = null) {
  if (user.role === 'admin') {
    const feeds = await getUserFeeds(env.DB, user.id, category);
    const ownerId = await getFeedOwnerId(env.DB);
    if (ownerId !== user.id) return feeds;
    const hidden = await getHiddenFeedIds(env, category ? await getUserFeeds(env.DB, user.id) : feeds);
    return feeds.map((f) => ({ ...f, memberVisible: !hidden.has(Number(f.id)) }));
  }
  const ownerId = await getFeedOwnerId(env.DB);
  if (!ownerId) return [];
  const all = await getUserFeeds(env.DB, ownerId);
  const hidden = await getHiddenFeedIds(env, all);
  return all.filter((f) => !hidden.has(Number(f.id)) && (!category || f.category === category));
}

/** 이 사용자에게 보여 줄 피드 하나 (없거나 숨김이면 null) */
export async function getVisibleFeed(env, user, feedId) {
  const feeds = await getVisibleFeeds(env, user);
  return feeds.find((f) => String(f.id) === String(feedId)) || null;
}
