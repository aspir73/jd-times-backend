import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptPayload, vapidAuthorization, b64urlEncode, b64urlDecode, sendPushToAll, addSubscription, SUBS_KEY } from '../src/webPush.js';

const enc = new TextEncoder();
const concat = (...p) => {
  const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of p) (o.set(x, i), (i += x.length));
  return o;
};
const hmac = async (key, data) =>
  new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), data));

async function makeSubscriber() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { keys, sub: { endpoint: 'https://push.example.com/send/abc', keys: { p256dh: b64urlEncode(pub), auth: b64urlEncode(auth) } }, pub, auth };
}

// 받는 쪽(브라우저) 복호화 — RFC 8291
async function decrypt(body, { keys, pub, auth }) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPublic = body.slice(21, 21 + idlen);
  const cipher = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, keys.privateKey, 256));
  const ikm = await hmac(await hmac(auth, secret), concat(enc.encode('WebPush: info\0'), pub, asPublic, new Uint8Array([1])));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher)
  );
  assert.equal(plain[plain.length - 1], 2);
  return new TextDecoder().decode(plain.slice(0, -1));
}

async function makeVapid() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { publicKey: b64urlEncode(pub), privateKey: jwk.d, verifyKey: kp.publicKey };
}

test('payload encryption round-trips (aes128gcm)', async () => {
  const s = await makeSubscriber();
  const text = JSON.stringify({ title: '🚨 긴급 속보', body: 'LG CNS 해킹' });
  const body = await encryptPayload(s.sub, text);
  assert.equal(await decrypt(body, s), text);
});

test('VAPID header is a valid ES256 JWT for the push origin', async () => {
  const v = await makeVapid();
  const auth = await vapidAuthorization('https://fcm.googleapis.com/fcm/send/xyz', { publicKey: v.publicKey, privateKey: v.privateKey });
  const m = auth.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  assert.ok(m);
  assert.equal(m[4], v.publicKey);
  const claims = JSON.parse(new TextDecoder().decode(b64urlDecode(m[2])));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.ok(claims.exp > Date.now() / 1000);
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, v.verifyKey, b64urlDecode(m[3]), enc.encode(`${m[1]}.${m[2]}`));
  assert.ok(ok);
});

test('sendPushToAll sends to subscribers and drops expired ones', async () => {
  const v = await makeVapid();
  const m = new Map();
  const env = {
    VAPID_PUBLIC_KEY: v.publicKey,
    VAPID_PRIVATE_KEY: v.privateKey,
    RSS_CACHE: { get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, val) => void m.set(k, val) },
  };
  const a = await makeSubscriber();
  const b = await makeSubscriber();
  b.sub.endpoint = 'https://push.example.com/send/expired';
  assert.equal((await addSubscription(env, 1, a.sub)).ok, true);
  assert.equal((await addSubscription(env, 1, b.sub)).ok, true);
  assert.equal((await addSubscription(env, 1, { endpoint: 'http://x', keys: {} })).ok, false);

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: !url.endsWith('expired'), status: url.endsWith('expired') ? 410 : 201 };
  };
  const r = await sendPushToAll(env, { title: 't' }, { fetchImpl });
  assert.equal(r.sent, 1);
  assert.equal(r.removed, 1);
  assert.equal(JSON.parse(m.get(SUBS_KEY)).length, 1);
  const toA = calls.find((c) => c.url === a.sub.endpoint);
  assert.equal(toA.init.headers['Content-Encoding'], 'aes128gcm');
  assert.equal(JSON.parse(await decrypt(toA.init.body, a)).title, 't');
});

test('trimSubscriptions: 한도를 넘으면 오래된 회원 구독부터 버리고 어드민 기기는 지킨다', async () => {
  const { trimSubscriptions } = await import('../src/webPush.js');
  const subs = [
    { endpoint: 'a1', role: 'admin' },
    { endpoint: 'u1', role: 'user' },
    { endpoint: 'u2', role: 'user' },
    { endpoint: 'old' }, // 예전 구독(역할 없음)은 어드민으로 취급
  ];
  assert.deepEqual(trimSubscriptions(subs, 3).map((s) => s.endpoint), ['a1', 'u2', 'old']);
  assert.deepEqual(trimSubscriptions(subs, 2).map((s) => s.endpoint), ['a1', 'old']);
  assert.equal(trimSubscriptions(subs, 10).length, 4);
});
