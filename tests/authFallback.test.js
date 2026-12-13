import test from 'node:test';
import assert from 'node:assert/strict';
import { saveFallbackUser, getFallbackUser, deleteFallbackUser, resetFallbackMemo } from '../src/authFallback.js';
import worker from '../src/index.js';

function fakeKv() {
  const store = new Map();
  let writes = 0;
  return {
    store,
    writes: () => writes,
    async get(key, type) {
      const v = store.get(key);
      return v == null ? null : type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, value) {
      writes++;
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };
}
const req = (path = '/api/auth/me', method = 'GET', token = 'tok') =>
  new Request(`https://x${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
const admin = { id: 1, email: 'a@example.com', role: 'admin', status: 'active' };
const brokenDb = { prepare: () => { throw new Error('D1 daily row read limit'); } };
const ctx = { waitUntil: () => {} };

test('어드민만 저장하고, 같은 세션은 하루에 한 번만 쓴다', async () => {
  resetFallbackMemo();
  const env = { RSS_CACHE: fakeKv() };
  const now = Date.now();
  assert.equal(await saveFallbackUser(req(), env, { ...admin, role: 'user' }, now), false);
  assert.equal(await saveFallbackUser(req(), env, admin, now), true);
  assert.equal(await saveFallbackUser(req(), env, admin, now + 3600_000), false);
  resetFallbackMemo(); // 다른 Worker 인스턴스
  assert.equal(await saveFallbackUser(req(), env, admin, now + 3600_000), false);
  assert.equal(env.RSS_CACHE.writes(), 1);
});

test('저장본은 허용한 읽기 경로에서만, 로그아웃하면 사라진다', async () => {
  resetFallbackMemo();
  const env = { RSS_CACHE: fakeKv() };
  await saveFallbackUser(req(), env, admin);
  assert.equal((await getFallbackUser(req(), env, '/api/admin/today-dashboard')).id, 1);
  assert.equal(await getFallbackUser(req('/api/admin/users'), env, '/api/admin/users'), null);
  assert.equal(await getFallbackUser(req('/x', 'POST'), env, '/api/admin/ceo-report'), null);
  assert.equal(await getFallbackUser(req('/x', 'GET', 'other'), env, '/api/auth/me'), null);
  await deleteFallbackUser(req(), env);
  assert.equal(await getFallbackUser(req(), env, '/api/auth/me'), null);
});

test('D1이 막히면 /api/auth/me는 저장본으로 통과, 저장본이 없으면 500(로그아웃시키지 않음)', async () => {
  resetFallbackMemo();
  const env = { RSS_CACHE: fakeKv(), DB: brokenDb };
  assert.equal((await worker.fetch(req(), env, ctx)).status, 500);
  await saveFallbackUser(req(), env, admin);
  const ok = await worker.fetch(req(), env, ctx);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).user.role, 'admin');
  assert.equal((await worker.fetch(req('/api/admin/users'), env, ctx)).status, 500);
});
