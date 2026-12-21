/**
 * 웹 푸시 알림 (긴급 속보 알림용, 2026-12-07).
 * 외부 라이브러리 없이 WebCrypto로 직접 구현한다:
 * - VAPID (RFC 8292): ES256 JWT로 발신자 증명. 공개키는 wrangler.toml [vars] VAPID_PUBLIC_KEY,
 *   비밀키(d 값)는 `wrangler secret put VAPID_PRIVATE_KEY`로만 둔다 (저장소 PUBLIC — 코드에 쓰지 않음).
 * - 내용 암호화 (RFC 8291, aes128gcm).
 * 구독 정보는 KV(push_subs:v1)에 둔다 (DB 스키마 변경 없음). 알림 대상은 앱에서 '알림 켜기'를 누른 어드민.
 */

export const SUBS_KEY = 'push_subs:v1';
const VAPID_SUBJECT = 'https://github.com/aspir73/jd-times-backend';
const enc = new TextEncoder();

export function b64urlEncode(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function hmac(key, data) {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

/** VAPID JWT (ES256). publicKey는 65바이트 비압축 공개키 base64url, privateKey는 d 값 base64url */
export async function vapidAuthorization(endpoint, { publicKey, privateKey, subject = VAPID_SUBJECT, now = Date.now() }) {
  const pub = b64urlDecode(publicKey);
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: privateKey,
    x: b64urlEncode(pub.slice(1, 33)),
    y: b64urlEncode(pub.slice(33, 65)),
    ext: true,
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64urlEncode(
    enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }))
  );
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64urlEncode(sig)}, k=${publicKey}`;
}

/** RFC 8291 aes128gcm 암호화 → 요청 본문 */
export async function encryptPayload(subscription, plaintext, { salt = crypto.getRandomValues(new Uint8Array(16)) } = {}) {
  const uaPublic = b64urlDecode(subscription.keys.p256dh);
  const authSecret = b64urlDecode(subscription.keys.auth);

  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const prkKey = await hmac(authSecret, ecdhSecret);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const record = concat(enc.encode(plaintext), new Uint8Array([2])); // 마지막 레코드 구분자
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, record));

  const rs = new Uint8Array([0, 0, 16, 0]); // 레코드 크기 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/** 구독 하나에 알림 보내기 → { ok, status, gone } */
export async function sendPush(env, subscription, payload, { fetchImpl = fetch } = {}) {
  const body = await encryptPayload(subscription, JSON.stringify(payload));
  const res = await fetchImpl(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuthorization(subscription.endpoint, {
        publicKey: env.VAPID_PUBLIC_KEY,
        privateKey: env.VAPID_PRIVATE_KEY,
      }),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '21600',
      Urgency: 'high',
    },
    body,
  });
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 };
}

export async function listSubscriptions(env) {
  const subs = await env.RSS_CACHE.get(SUBS_KEY, 'json');
  return Array.isArray(subs) ? subs : [];
}

function validSubscription(sub) {
  try {
    return (
      new URL(sub?.endpoint).protocol === 'https:' &&
      b64urlDecode(sub?.keys?.p256dh).length === 65 &&
      b64urlDecode(sub?.keys?.auth).length >= 16
    );
  } catch {
    return false;
  }
}

export const MAX_SUBSCRIPTIONS = 30; // 한 알림에 푸시 요청이 구독 수만큼 나간다 — 요청당 외부 요청 50개 한도 안

export async function addSubscription(env, userId, sub, userAgent = '', role = 'admin') {
  if (!validSubscription(sub)) return { ok: false, error: 'INVALID_SUBSCRIPTION' };
  const subs = (await listSubscriptions(env)).filter((s) => s.endpoint !== sub.endpoint);
  subs.push({
    userId,
    role,
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    ua: String(userAgent).slice(0, 160),
    createdAt: new Date().toISOString(),
  });
  await env.RSS_CACHE.put(SUBS_KEY, JSON.stringify(trimSubscriptions(subs)));
  return { ok: true, count: subs.filter((s) => s.userId === userId).length };
}

/** 한도를 넘으면 오래된 회원 구독부터 버린다 (어드민 기기 알림은 회원 가입 때문에 밀려나지 않게) */
export function trimSubscriptions(subs, max = MAX_SUBSCRIPTIONS) {
  let out = subs;
  while (out.length > max) {
    const i = out.findIndex((s) => s.role !== 'admin' && s.role != null);
    out = out.filter((_, idx) => idx !== (i === -1 ? 0 : i));
  }
  return out;
}

export async function removeSubscription(env, userId, endpoint) {
  const subs = await listSubscriptions(env);
  const next = subs.filter((s) => !(s.endpoint === endpoint && s.userId === userId));
  if (next.length !== subs.length) await env.RSS_CACHE.put(SUBS_KEY, JSON.stringify(next));
  return { ok: true, removed: subs.length - next.length };
}

/** 등록된 모든 구독(또는 userId의 구독)에 보내고, 만료된 구독(404·410)은 지운다 */
export async function sendPushToAll(env, payload, { userId, adminOnly = false, fetchImpl } = {}) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return { skipped: 'VAPID_NOT_CONFIGURED' };
  const subs = await listSubscriptions(env);
  // adminOnly: 운영 알림(흐름 고장)은 회원 기기에 보내지 않는다. role이 없는 예전 구독은 어드민 것이다(회원 기능 전)
  const targets = subs.filter((s) => (userId == null || s.userId === userId) && (!adminOnly || s.role === 'admin' || s.role == null));
  if (!targets.length) return { sent: 0, targets: 0 };
  const results = await Promise.all(
    targets.map((s) => sendPush(env, s, payload, { fetchImpl }).catch((err) => ({ ok: false, error: String(err?.message || err) })))
  );
  const gone = new Set(targets.filter((_, i) => results[i].gone).map((s) => s.endpoint));
  if (gone.size) await env.RSS_CACHE.put(SUBS_KEY, JSON.stringify(subs.filter((s) => !gone.has(s.endpoint))));
  return {
    targets: targets.length,
    sent: results.filter((r) => r.ok).length,
    removed: gone.size,
    statuses: results.map((r) => r.status ?? r.error),
  };
}
