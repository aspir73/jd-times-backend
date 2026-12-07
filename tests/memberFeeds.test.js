import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { getVisibleFeeds, getVisibleFeed, setMemberVisible, MEMBER_HIDDEN_KEY } from '../src/memberFeeds.js';
import { getSubscribedFeeds, resetDailyMarkers } from '../src/db.js';

function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => {
        const r = sqlite.prepare(sql).run(...params);
        return { meta: { changes: r.changes } };
      },
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
    });
    return make([]);
  };
  return { sqlite, prepare };
}
function fakeKv() {
  const store = new Map();
  return { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => store.set(k, v), store };
}

function setup() {
  const DB = fakeD1();
  DB.sqlite.exec(`INSERT INTO users (id, role, status) VALUES (1, 'admin', 'active'), (2, 'user', 'active');
    INSERT INTO feeds (id, title, type, rss_url, category) VALUES
      (1, '보안', 'GOOGLE_KEYWORD', 'u1', '보안'), (2, '특별정비구역', 'GOOGLE_KEYWORD', 'u2', '개인'),
      (3, 'LG전자', 'GOOGLE_KEYWORD', 'u3', '기업'), (9, '회원피드', 'GOOGLE_KEYWORD', 'u9', '기타');
    INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES
      (1, 1, '보안', '보안'), (1, 2, '특별정비구역', '개인'), (1, 3, 'LG전자', '기업'), (2, 9, '회원피드', '기타');`);
  return { DB, RSS_CACHE: fakeKv() };
}

const ADMIN = { id: 1, role: 'admin' };
const MEMBER = { id: 2, role: 'user' };

test('member sees the admin feeds except the personal one, not their own old feeds', async () => {
  const env = setup();
  const ids = (await getVisibleFeeds(env, MEMBER)).map((f) => f.id).sort();
  assert.deepEqual(ids, [1, 3]);
  assert.equal(await getVisibleFeed(env, MEMBER, 2), null);
  assert.equal(await getVisibleFeed(env, MEMBER, 9), null);
  assert.equal((await getVisibleFeeds(env, MEMBER, '기업')).length, 1);
  // 어드민은 전부 + 회원 공개 표시
  const admin = await getVisibleFeeds(env, ADMIN);
  assert.equal(admin.length, 3);
  assert.equal(admin.find((f) => f.id === 2).memberVisible, false);
  assert.equal(admin.find((f) => f.id === 1).memberVisible, true);
});

test('admin toggles member visibility', async () => {
  const env = setup();
  assert.deepEqual(await setMemberVisible(env, 3, false), { feedId: 3, memberVisible: false });
  assert.deepEqual((await getVisibleFeeds(env, MEMBER)).map((f) => f.id), [1]);
  await setMemberVisible(env, 2, true);
  assert.deepEqual((await getVisibleFeeds(env, MEMBER)).map((f) => f.id).sort(), [1, 2]);
  assert.deepEqual(JSON.parse(env.RSS_CACHE.store.get(MEMBER_HIDDEN_KEY)), [3]);
});

test('collection only covers feeds an active admin subscribes to', async () => {
  const env = setup();
  assert.deepEqual((await getSubscribedFeeds(env.DB)).map((f) => f.id), [1, 2, 3]);
});

test('midnight reset also clears a member\'s markers on the admin 보안 feed', async () => {
  const env = setup();
  env.DB.sqlite.exec(`INSERT INTO archived_articles (article_id, feed_id, title, link) VALUES ('a1', 1, 't', 'l');
    INSERT INTO user_article_status (user_id, article_id, is_bookmarked, is_picked) VALUES (2, 'a1', 1, 1), (1, 'a1', 1, 0);`);
  const r = await resetDailyMarkers(env.DB, ['보안', 'LG전자'], { ownerId: 1 });
  assert.equal(r.updated, 2);
});
