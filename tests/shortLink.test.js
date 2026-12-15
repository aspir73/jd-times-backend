import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { attachShortIds, handleShortLink, shortIdsFor, pickTarget, stripTracking } from '../src/shortLink.js';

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
  return { sqlite, DB: { prepare } };
}
const add = (env, id, link, original = null) =>
  env.sqlite
    .prepare('INSERT INTO archived_articles (article_id, title, link, original_link) VALUES (?, ?, ?, ?)')
    .run(id, 't', link, original);

const ID = 'abcdef0123456789'.padEnd(64, '1');
const get = (path) => new Request(`https://x.test${path}`);

test('stripTracking: 추적 파라미터와 #조각만 뗀다', () => {
  assert.equal(stripTracking('https://a.com/n/1?utm_source=x&id=7&fbclid=z#top'), 'https://a.com/n/1?id=7');
  assert.equal(stripTracking('https://a.com/n/1'), 'https://a.com/n/1');
  assert.equal(stripTracking('not a url'), 'not a url');
});

test('pickTarget: 원문이 있으면 원문, 구글 뉴스 링크는 뒤로', () => {
  assert.equal(pickTarget({ link: 'https://news.google.com/rss/articles/x', original_link: 'https://o.com/a?utm_medium=m' }), 'https://o.com/a');
  assert.equal(pickTarget({ link: 'https://news.google.com/rss/articles/x', original_link: null }), 'https://news.google.com/rss/articles/x');
  assert.equal(pickTarget({ link: 'javascript:alert(1)' }), null);
  assert.equal(
    pickTarget({ link: 'https://news.google.com/rss/articles/x', original_link: 'https://www.etnews.com/tools/image_popup.html?v=1' }),
    'https://news.google.com/rss/articles/x'
  );
  assert.equal(pickTarget(null), null);
});

test('/s/<id>: 앞 10자로 찾아 302, 없으면 404, 다른 경로·메서드는 null', async () => {
  const env = fakeEnv();
  add(env, ID, 'https://news.google.com/rss/articles/x', 'https://o.com/a');
  const ok = await handleShortLink(get(`/s/${ID.slice(0, 10)}`), env, `/s/${ID.slice(0, 10)}`);
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.get('Location'), 'https://o.com/a');
  const miss = await handleShortLink(get('/s/0000000000'), env, '/s/0000000000');
  assert.equal(miss.status, 404);
  assert.equal(await handleShortLink(get('/api/rss'), env, '/api/rss'), null);
  assert.equal(await handleShortLink(new Request('https://x.test/s/abcdef0123', { method: 'POST' }), env, '/s/abcdef0123'), null);
});

test('attachShortIds: 보관 기사 링크와 같은 항목에만 shortId', async () => {
  const env = fakeEnv();
  const ID2 = '1234567890'.padEnd(64, 'a');
  add(env, ID, 'https://news.google.com/rss/articles/x', 'https://o.com/a');
  add(env, ID2, 'https://p.com/paywalled');
  const runs = [
    {
      generatedAt: '2026-12-09 07:00',
      top: [
        { articleId: ID, link: 'https://o.com/a/?utm_source=k' }, // 같은 기사 (추적 파라미터·슬래시 차이)
        { articleId: ID2, link: 'https://free.com/replacement' }, // 유료 기사를 무료로 바꾼 항목 → 제외
        { articleId: 'f'.repeat(64), link: 'https://z.com/1' }, // 보관 없음
        { link: 'https://z.com/2' }, // 기사ID 없음
      ],
    },
  ];
  const out = await attachShortIds(env, runs);
  assert.equal(out[0].top[0].shortId, ID.slice(0, 10));
  assert.equal(out[0].top[1].shortId, undefined);
  assert.equal(out[0].top[2].shortId, undefined);
  assert.equal(out[0].top[3].shortId, undefined);
});

test('shortIdsFor: 일치하는 것만 Map에, 90개 넘어도 나눠 조회', async () => {
  const env = fakeEnv();
  const items = [];
  for (let n = 0; n < 200; n++) {
    const id = n.toString(16).padStart(10, '0').padEnd(64, 'b');
    add(env, id, `https://s.com/${n}`);
    items.push({ articleId: id, link: n % 2 ? `https://s.com/${n}` : `https://other.com/${n}` });
  }
  const map = await shortIdsFor(env, items);
  assert.equal(map.size, 100); // 홀수만 링크가 일치
  assert.equal([...map.values()][0].length, 10);
  assert.equal((await shortIdsFor(env, items, { maxIds: 10 })).size, 5);
  assert.equal((await shortIdsFor({}, items)).size, 0);
});

test('클릭 기록: GET은 기록(봇 구분), HEAD·없는 기사는 기록 안 함, 집계는 사람 클릭순', async () => {
  const { isBotUserAgent, getClickStats } = await import('../src/shortLink.js');
  assert.equal(isBotUserAgent('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'), false);
  assert.equal(isBotUserAgent('facebookexternalhit/1.1'), true);
  assert.equal(isBotUserAgent('Slackbot-LinkExpanding 1.0'), true);
  assert.equal(isBotUserAgent(''), true);
  assert.equal(isBotUserAgent('Dart/3.12 (dart:io)'), true);
  assert.equal(isBotUserAgent('Mozilla/5.0 (Linux; Android 14) KakaoTalk/10.0 NAVER(inapp)'), false);

  const env = fakeEnv();
  env.DB.prepare = ((orig) => (sql) => {
    const q = orig(sql);
    const run = (params) => ({ ...q.bind(...params), run: async () => env.sqlite.prepare(sql).run(...params) });
    return { ...q, bind: (...p) => run(p) };
  })(env.DB.prepare);
  add(env, ID, 'https://news.google.com/rss/articles/x', 'https://o.com/a');
  const human = 'Mozilla/5.0 (iPhone) Safari/604.1';
  const mk = (method, ua) => new Request(`https://x.test/s/${ID.slice(0, 10)}`, { method, headers: { 'User-Agent': ua } });
  await handleShortLink(mk('GET', human), env, `/s/${ID.slice(0, 10)}`);
  await handleShortLink(mk('GET', `${human} other-device`), env, `/s/${ID.slice(0, 10)}`);
  await handleShortLink(mk('GET', 'KakaoTalk-Scrap/1.0'), env, `/s/${ID.slice(0, 10)}`);
  await handleShortLink(mk('HEAD', human), env, `/s/${ID.slice(0, 10)}`);
  await handleShortLink(mk('GET', human), env, '/s/00000000ff');
  const stats = await getClickStats(env, { days: 1 });
  assert.equal(stats.items.length, 1);
  assert.equal(stats.items[0].human_clicks, 2);
  assert.equal(stats.items[0].bot_clicks, 1);
  assert.deepEqual(stats.totals, { human: 2, bot: 1 });
  assert.equal(stats.daily.length, 1);
});

test('클릭 집계: 같은 기사·같은 브라우저의 10초 안 반복은 1번', async () => {
  const { getClickStats } = await import('../src/shortLink.js');
  const env = fakeEnv();
  add(env, ID, 'https://o.com/a');
  const ins = env.sqlite.prepare("INSERT INTO short_link_clicks (article_id, clicked_at, is_bot, ua) VALUES (?, datetime('now', ?), 0, ?)");
  for (const sec of ['-100 seconds', '-100 seconds', '-98 seconds', '-95 seconds']) ins.run(ID, sec, 'KnoxTeams');
  ins.run(ID, '-30 seconds', 'KnoxTeams'); // 한참 뒤 → 따로
  ins.run(ID, '-100 seconds', 'Chrome'); // 다른 브라우저 → 따로
  const stats = await getClickStats(env, { days: 1 });
  assert.equal(stats.items[0].human_clicks, 3);
  assert.equal(stats.totals.human, 3);
});

test('rememberOriginalLink: 변환 전 구글 기사를 스크랩하면 원문을 적어 짧은 링크가 붙는다', async () => {
  const { rememberOriginalLink } = await import('../src/shortLink.js');
  const env = fakeEnv();
  const id = 'abcdef0123'.padEnd(64, 'c');
  const google = 'https://news.google.com/rss/articles/XYZ';
  add(env, id, google);
  const original = 'https://press.example.com/a/1';
  assert.equal((await shortIdsFor(env, [{ articleId: id, link: original }])).size, 0);

  // 요청한 링크가 보관 링크와 다르거나, 기사 아닌 주소면 쓰지 않는다
  await rememberOriginalLink(env, { articleId: id, feedLink: 'https://news.google.com/rss/articles/OTHER', originalLink: original });
  await rememberOriginalLink(env, { articleId: id, feedLink: google, originalLink: 'https://lh3.googleusercontent.com/abc=w16' });
  assert.equal((await shortIdsFor(env, [{ articleId: id, link: original }])).size, 0);

  await rememberOriginalLink(env, { articleId: id, feedLink: google, originalLink: original });
  assert.equal((await shortIdsFor(env, [{ articleId: id, link: original }])).get(id), id.slice(0, 10));

  // 이미 원문이 있으면 덮어쓰지 않는다
  await rememberOriginalLink(env, { articleId: id, feedLink: google, originalLink: 'https://evil.example.com/' });
  assert.equal((await shortIdsFor(env, [{ articleId: id, link: original }])).size, 1);
});

test('회차 표시: ?r=0700 링크로 열리면 회차별로 센다 (표시 없는 클릭은 제외, 잘못된 값은 무시)', async () => {
  const { getClickStats, parseRunParam, packUa } = await import('../src/shortLink.js');
  assert.equal(parseRunParam('0700'), '0700');
  assert.equal(parseRunParam('7'), null);
  assert.equal(parseRunParam('abcd'), null);
  assert.equal(packUa('UA', '1230'), 'UA|r=1230');
  assert.equal(packUa('UA', null), 'UA');

  const env = fakeEnv();
  env.DB.prepare = ((orig) => (sql) => {
    const q = orig(sql);
    const run = (params) => ({ ...q.bind(...params), run: async () => env.sqlite.prepare(sql).run(...params) });
    return { ...q, bind: (...p) => run(p) };
  })(env.DB.prepare);
  add(env, ID, 'https://news.google.com/rss/articles/x', 'https://o.com/a');
  const sid = ID.slice(0, 10);
  const open = (qs, ua) => handleShortLink(new Request(`https://x.test/s/${sid}${qs}`, { headers: { 'User-Agent': ua } }), env, `/s/${sid}`);
  const res = await open('?r=0700', 'Mozilla/5.0 (iPhone) Safari/604.1');
  assert.equal(res.status, 302); // 회차 표시가 있어도 원문으로 이동
  await open('?r=1230', 'Mozilla/5.0 (iPhone) Safari/604.1');
  await open('?r=1230', 'Mozilla/5.0 (Android) Chrome/120');
  await open('?r=zzzz', 'Mozilla/5.0 (Mac) Safari'); // 표시 무시, 클릭은 기록
  await open('?r=0700', 'KakaoTalk-Scrap/1.0'); // 봇
  const stats = await getClickStats(env, { days: 1 });
  assert.equal(stats.totals.human, 4);
  const by = Object.fromEntries(stats.byRun.map((r) => [r.run, [r.human_clicks, r.bot_clicks]]));
  assert.deepEqual(by, { '0700': [1, 1], '1230': [2, 0] });
});
