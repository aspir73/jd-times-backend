import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERMISSIONS_KEY,
  DEFAULT_PERMISSIONS,
  getMemberPermissions,
  permissionsFor,
  setMemberPermissions,
  normalizePermissions,
  resetPermissionsMemo,
} from '../src/memberPermissions.js';

function kv(initial) {
  const store = new Map(initial ? [[PERMISSIONS_KEY, JSON.stringify(initial)]] : []);
  let puts = 0;
  return {
    get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
    put: async (k, v) => {
      puts++;
      store.set(k, v);
    },
    puts: () => puts,
  };
}

test('기본값: 피드 추가·복사 꺼짐, 속보 알림·스크랩 켜짐', async () => {
  resetPermissionsMemo();
  assert.deepEqual(await getMemberPermissions({ RSS_CACHE: kv() }), { feeds: false, copyTop: false, insights: false, breakingPush: true, scraps: true });
  assert.deepEqual(DEFAULT_PERMISSIONS, { feeds: false, copyTop: false, insights: false, breakingPush: true, scraps: true });
});

test('저장값은 알려진 불리언만 반영하고 빠진 키는 기본값', () => {
  assert.deepEqual(normalizePermissions({ feeds: true, copyTop: 'yes', zzz: true }), { feeds: true, copyTop: false, insights: false, breakingPush: true, scraps: true });
});

test('어드민은 항상 전부 허용, 회원은 저장된 설정', async () => {
  resetPermissionsMemo();
  const env = { RSS_CACHE: kv({ scraps: false, breakingPush: false }) };
  assert.equal((await permissionsFor(env, { role: 'admin' })).scraps, true);
  const m = await permissionsFor(env, { role: 'user' });
  assert.equal(m.scraps, false);
  assert.equal(m.breakingPush, false);
});

test('저장: 보낸 키만 바꾸고 KV 쓰기는 1번, 이후 읽기는 메모리', async () => {
  resetPermissionsMemo();
  const store = kv();
  const env = { RSS_CACHE: store };
  const next = await setMemberPermissions(env, { feeds: true });
  assert.deepEqual(next, { feeds: true, copyTop: false, insights: false, breakingPush: true, scraps: true });
  assert.equal(store.puts(), 1);
  assert.equal((await getMemberPermissions(env)).feeds, true);
});

test('KV 읽기 실패 시 기본값', async () => {
  resetPermissionsMemo();
  const env = { RSS_CACHE: { get: async () => { throw new Error('kv down'); } } };
  assert.deepEqual(await getMemberPermissions(env), DEFAULT_PERMISSIONS);
});
