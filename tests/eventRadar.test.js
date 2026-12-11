import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  addEvent,
  analyzeArticles,
  buildCustomEvent,
  eventPhase,
  getEventDetail,
  getEventList,
  getScheduleSignals,
  groupSameStory,
  isScheduleSignal,
  listEvents,
  pickActiveEvents,
  syncEventFeeds,
  titleMatcher,
  updateEvent,
} from '../src/eventRadar.js';
import { BUILTIN_EVENTS } from '../src/eventCatalog.js';

function fakeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      run: async () => sqlite.prepare(sql).run(...params),
      all: async () => ({ results: sqlite.prepare(sql).all(...params).map((r) => ({ ...r })) }),
      first: async () => {
        const r = sqlite.prepare(sql).get(...params);
        return r ? { ...r } : null;
      },
    });
    return make([]);
  };
  const kv = new Map();
  return {
    sqlite,
    kv,
    DB: { prepare, batch: async (stmts) => Promise.all(stmts.map((s) => s.run())) },
    RSS_CACHE: {
      get: async (k, type) => (kv.has(k) ? (type === 'json' ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
      put: async (k, v) => void kv.set(k, v),
    },
  };
}

const NOW = Date.parse('2026-12-12T00:00:00Z'); // KST 12/12 09:00
const ces = BUILTIN_EVENTS.find((e) => e.id === 'ces-2027');

test('일정표: 날짜 형식·ID·검색어가 모두 올바르다', () => {
  const ids = new Set();
  for (const e of BUILTIN_EVENTS) {
    assert.match(e.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(e.id), e.id);
    ids.add(e.id);
    assert.ok(e.match.length, e.id);
    if (!e.tbd) {
      assert.match(e.start, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(e.end >= e.start, e.id);
      for (const phase of ['pre', 'live', 'post']) assert.match(e.queries[phase], /^when:\dd /, `${e.id} ${phase}`);
    }
  }
});

test('eventPhase: 예정 → 예고 → 진행 → 후속 → 지남', () => {
  assert.deepEqual(eventPhase(ces, '2026-12-01'), { phase: 'upcoming', dday: 36 });
  assert.deepEqual(eventPhase(ces, '2026-12-12'), { phase: 'pre', dday: 25 });
  assert.equal(eventPhase(ces, '2027-01-06').phase, 'live');
  assert.equal(eventPhase(ces, '2027-01-09').phase, 'live');
  assert.equal(eventPhase(ces, '2027-01-16').phase, 'post');
  assert.equal(eventPhase(ces, '2027-01-17').phase, 'done');
  assert.equal(eventPhase({ tbd: true }, '2026-12-12').phase, 'watch');
});

test('titleMatcher: 약어는 단어 경계·대문자, 지난해 행사는 제외', () => {
  const m = titleMatcher(ces);
  assert.ok(m('LG전자, CES 2027 혁신상 수상'));
  assert.ok(m('삼성, CES서 AI홈 공개'));
  assert.ok(m('What to expect at CES27'));
  assert.ok(!m('Cloud services prices rise'));
  assert.ok(!m('ACCESS control update'));
  assert.ok(!m('CES 2026 에서 화제였던 제품'));
});

test('pickActiveEvents: 오늘은 CES만, 겹치면 최대 2개를 진행 중·중요도순으로', async () => {
  const env = fakeEnv();
  const events = await listEvents(env);
  assert.deepEqual(pickActiveEvents(events, '2026-12-12').map((e) => e.id), ['ces-2027']);
  assert.deepEqual(pickActiveEvents(events, '2027-01-26').map((e) => e.id), ['ahr-2027', 'unpacked-2027-h1']); // 진행 중이 먼저
  assert.ok(pickActiveEvents(events, '2027-01-08').length <= 2);
});

test('syncEventFeeds: 처음엔 만들고 구독, 단계가 바뀌면 검색어만 교체, 지우지 않는다', async () => {
  const env = fakeEnv();
  const first = await syncEventFeeds(env, 1, NOW);
  assert.deepEqual(first.created, ['ces-2027']);
  const feed = env.sqlite.prepare("SELECT * FROM feeds WHERE type='EVENT'").get();
  assert.equal(feed.title, '📅 CES 2027');
  assert.ok(feed.rss_url.startsWith('https://news.google.com/rss/search?q='));
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) c FROM user_feeds WHERE user_id=1').get().c, 1);

  const again = await syncEventFeeds(env, 1, NOW);
  assert.deepEqual([again.created, again.updated], [[], []]);

  const live = await syncEventFeeds(env, 1, Date.parse('2027-01-07T00:00:00Z'));
  assert.ok(live.updated.includes('ces-2027'));
  assert.ok(live.activeFeedIds.has(feed.id));
  assert.match(env.sqlite.prepare('SELECT keyword FROM feeds WHERE id=?').get(feed.id).keyword, /^when:1d/);

  // 사용자가 구독 해제하면 다시 넣지 않는다
  env.sqlite.prepare('DELETE FROM user_feeds WHERE feed_id=?').run(feed.id);
  await syncEventFeeds(env, 1, Date.parse('2027-01-12T00:00:00Z'));
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) c FROM user_feeds WHERE feed_id=?').get(feed.id).c, 0);

  const later = await syncEventFeeds(env, 1, Date.parse('2027-07-20T00:00:00Z'));
  assert.equal(later.activeFeedIds.size, 0);
  assert.ok(env.sqlite.prepare('SELECT 1 FROM feeds WHERE id=?').get(feed.id));
});

test('일정 추가·수정·숨기기', async () => {
  const env = fakeEnv();
  const ev = await addEvent(env, { name: 'Amazon 신제품 행사', start: '2026-12-20', keywords: 'Alexa+, 아마존 (행사)', company: '아마존' });
  assert.equal(ev.end, '2026-12-20');
  assert.deepEqual(ev.match, ['Alexa+', '아마존 행사']);
  assert.match(ev.queries.pre, /^when:2d \("Alexa\+" OR "아마존 행사"\)/);
  assert.ok((await getEventList(env, 1, NOW)).events.some((e) => e.id === ev.id && e.phase === 'pre' && e.dday === 8));

  await updateEvent(env, 'unpacked-2027-h1', { start: '2027-02-03', dateStatus: 'confirmed' });
  const u = (await listEvents(env)).find((e) => e.id === 'unpacked-2027-h1');
  assert.deepEqual([u.start, u.end, u.dateStatus, u.dateNote], ['2027-02-03', '2027-02-03', 'confirmed', '']);

  await updateEvent(env, 'ahr-2027', { hidden: true });
  assert.ok(!(await listEvents(env)).some((e) => e.id === 'ahr-2027'));

  // 날짜 미정 항목에 날짜를 넣으면 검색어가 생긴다
  await updateEvent(env, 'apple-robot-homeview', { start: '2027-10-01' });
  assert.ok((await listEvents(env)).find((e) => e.id === 'apple-robot-homeview').queries.pre);

  assert.equal(await updateEvent(env, 'nope', { hidden: true }), null);
  assert.throws(() => buildCustomEvent({ name: '' }), /NAME_REQUIRED/);
  assert.throws(() => buildCustomEvent({ name: 'x', start: '1/2' }), /INVALID_DATE/);
  assert.throws(() => buildCustomEvent({ name: 'x', start: '2027-01-02', end: '2027-01-01' }), /INVALID_DATE/);
});

test('groupSameStory: 같은 소식은 묶고 매체 수를 센다', () => {
  const g = groupSameStory([
    { title: 'LG전자 CES 2027 혁신상 24개 수상 - 연합뉴스', source: '연합뉴스' },
    { title: 'LG전자, CES 2027 혁신상 24개 수상 - 뉴시스', source: '뉴시스' },
    { title: '삼성전자 CES 2027 참가 로봇 공개 예고 - 지디넷', source: '지디넷' },
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0].outlets, 2);
});

test('analyzeArticles: 발행일로 전·중·후를 나누고 기업·주제를 센다', () => {
  const a = (title, day) => ({ title, day, source: title, publishedAt: Date.parse(`${day}T03:00:00Z`) });
  const r = analyzeArticles(
    ces,
    [a('LG전자 CES 앞두고 홈 로봇 예고', '2026-12-20'), a('삼성 CES에서 AI홈 발표', '2027-01-06'), a('CES 결산 중국 TCL 약진', '2027-01-10')],
    '2027-01-10'
  );
  assert.deepEqual([r.phases.pre.stories, r.phases.live.stories, r.phases.post.stories], [1, 1, 1]);
  assert.deepEqual(r.companies.map((c) => c.name).sort(), ['LG', '삼성', '중국 업체']);
  assert.ok(r.topics.some((t) => t.name === '로봇'));
  assert.equal(r.daily.length, 14);
});

test('getEventDetail: 내 구독 피드의 해당 행사 기사만 찾는다', async () => {
  const env = fakeEnv();
  env.sqlite.exec("INSERT INTO user_feeds (user_id, feed_id, title) VALUES (1, 5, 'a')");
  const ins = env.sqlite.prepare(
    "INSERT INTO archived_articles (article_id, feed_id, title, link, source, pub_date_epoch, first_seen_at) VALUES (?, ?, ?, ?, 's', ?, '2026-12-11 01:00:00')"
  );
  const t = Date.parse('2026-12-11T01:00:00Z');
  ins.run('a'.repeat(64), 5, 'LG전자 CES 2027 혁신상', 'https://x.com/1', t);
  ins.run('b'.repeat(64), 5, 'Cloud services prices rise', 'https://x.com/2', t);
  ins.run('c'.repeat(64), 9, 'CES 2027 남의 피드 기사', 'https://x.com/3', t);
  const d = await getEventDetail(env, 1, 'ces-2027', NOW);
  assert.equal(d.total, 1);
  assert.equal(d.phases.pre.items[0].shortId, 'aaaaaaaaaa');
  assert.equal(d.event.collecting, true);
  assert.equal(d.event.queries, undefined);
  assert.equal(await getEventDetail(env, 1, 'nope', NOW), null);
});

test('새 일정 신호: 주요 기업 + 공개 날짜가 있는 제목만', async () => {
  assert.ok(isScheduleSignal('삼성전자, 1월 21일 갤럭시 언팩 초청장 발송'));
  assert.ok(isScheduleSignal('Google sends invites for January 14 launch event'));
  assert.ok(!isScheduleSignal('삼성전자 주가 1월 3일 급등'));
  assert.ok(!isScheduleSignal('동네 축제 1월 3일 개최한다'));
  const env = fakeEnv();
  env.sqlite.exec("INSERT INTO user_feeds (user_id, feed_id, title) VALUES (1, 5, 'a')");
  env.sqlite.exec(
    "INSERT INTO archived_articles (article_id, feed_id, title, link, source, first_seen_at) VALUES ('s1', 5, '삼성전자, 1월 21일 언팩 초청장 발송', 'https://x.com/1', 's', '2026-12-11 01:00:00')"
  );
  assert.equal((await getScheduleSignals(env, 1, NOW)).items.length, 1);
});
