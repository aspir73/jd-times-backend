import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  backfillOriginalLinks,
  dailyExportEndMs,
  formatKst,
  getDailyExportRows,
  sendDailyExport,
} from '../src/dailyExport.js';

/** node:sqlite 위에 D1 바인딩과 같은 모양(prepare/bind/all/run, batch)을 얹은 테스트용 DB */
function fakeD1() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      run: async () => sqlite.prepare(sql).run(...params),
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
      _exec: () => sqlite.prepare(sql).run(...params),
    });
    return make([]);
  };
  return { sqlite, prepare, batch: async (stmts) => stmts.map((s) => s._exec()) };
}

const GOOGLE = (n) => `https://news.google.com/rss/articles/CBMi${n}?oc=5`;

function seed(db) {
  const s = db.sqlite;
  s.exec(`INSERT INTO feeds (id, title, type, rss_url, category) VALUES
    (1, '보안', 'GOOGLE_KEYWORD', 'https://news.google.com/rss/search?q=a', '보안'),
    (2, '남의피드', 'GOOGLE_KEYWORD', 'https://news.google.com/rss/search?q=b', '기타')`);
  s.exec(`INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES (1, 1, '내 보안', 'AI/보안'), (2, 2, '남의피드', '기타')`);
  const ins = s.prepare(`INSERT INTO archived_articles
      (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at, original_link)
      VALUES (?, ?, '보안', ?, ?, '보안뉴스', '보안', '', ?, '요약', ?, ?)`);
  // 내보내기 기준 시각: 2026-11-27 22:00 UTC (= 11-28 07:00 KST)
  ins.run('a-old', 1, '어제 6시 반 기사(범위 밖)', GOOGLE(1), Date.parse('2026-11-26T21:00:00Z'), '2026-11-26 21:30:00', null);
  ins.run('a-in1', 1, 'AI 모델 취약점 공개', GOOGLE(2), Date.parse('2026-11-27T01:00:00Z'), '2026-11-27 02:00:00', 'https://www.boannews.com/a/1');
  ins.run('a-in2', 1, '삼성 보안 업데이트', GOOGLE(3), Date.parse('2026-11-27T10:00:00Z'), '2026-11-27 12:00:00', null);
  ins.run('a-edge', 1, '07시 정각 수집(다음 날 몫)', GOOGLE(4), Date.parse('2026-11-27T21:59:00Z'), '2026-11-27 22:00:00', null);
  ins.run('b-other', 2, '다른 사용자 피드 기사', GOOGLE(5), Date.parse('2026-11-27T05:00:00Z'), '2026-11-27 05:00:00', null);
}

const END = Date.parse('2026-11-27T22:00:00Z');

/** backfill 결과에서 처리 건수만 */
const pickCounts = (r) => ({ tried: r.tried, decoded: r.decoded });

test('formatKst renders Korean time', () => {
  assert.equal(formatKst(Date.parse('2026-11-27T22:00:00Z')), '2026-11-28 07:00');
  assert.equal(formatKst(NaN), '');
});

test('export rows: last 24h, only the user\'s feeds, user\'s feed names, original link preferred', async () => {
  const db = fakeD1();
  seed(db);
  const rows = await getDailyExportRows(db, { userId: 1, endMs: END });
  assert.deepEqual(rows.map((r) => r.id), ['a-in1', 'a-in2']);
  assert.equal(rows[0].feed, '내 보안');
  assert.equal(rows[0].category, 'AI/보안');
  assert.equal(rows[0].link, 'https://www.boannews.com/a/1');
  assert.equal(rows[0].linkIsOriginal, true);
  assert.equal(rows[1].link, GOOGLE(3)); // 아직 변환 안 됐으면 구글 링크로 대체
  assert.equal(rows[0].collectedAt, '2026-11-27 11:00');
});

test('export skips articles published more than 3 days before they were collected', async () => {
  const db = fakeD1();
  seed(db);
  const ins = db.sqlite.prepare(`INSERT INTO archived_articles
      (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at)
      VALUES (?, 1, '보안', ?, ?, '보안뉴스', '보안', '', ?, '', '2026-11-27 10:00:00')`);
  const collected = Date.parse('2026-11-27T10:00:00Z');
  ins.run('stale', '두 달 전 기사(새 피드 첫 수집)', GOOGLE(6), Date.parse('2026-09-27T00:00:00Z'));
  ins.run('edge-in', '정확히 3일 전 기사', GOOGLE(7), collected - 3 * 24 * 3600 * 1000);
  ins.run('edge-out', '3일하고 1분 전 기사', GOOGLE(8), collected - 3 * 24 * 3600 * 1000 - 60000);
  ins.run('nodate', '발행일 모름', GOOGLE(9), null);
  const ids = (await getDailyExportRows(db, { userId: 1, endMs: END })).map((r) => r.id);
  assert.ok(!ids.includes('stale'));
  assert.ok(!ids.includes('edge-out'));
  assert.ok(ids.includes('edge-in'));
  assert.ok(ids.includes('nodate'));
  assert.ok(ids.includes('a-in1'));
});

test('export blanks fake summaries (google "title&nbsp;&nbsp;source") and keeps real ones', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET summary = 'AI 모델 취약점 공개&nbsp;&nbsp;파이낸셜뉴스' WHERE article_id = 'a-in1'`);
  db.sqlite.exec(`UPDATE archived_articles SET summary = '삼성전자가 스마트싱스 기기 보안 업데이트를 이번 주부터 배포한다고 밝혔다.' WHERE article_id = 'a-in2'`);
  const rows = await getDailyExportRows(db, { userId: 1, endMs: END });
  assert.equal(rows[0].summary, '');
  assert.equal(rows[1].summary, '삼성전자가 스마트싱스 기기 보안 업데이트를 이번 주부터 배포한다고 밝혔다.');
});

test('export marks non-Google links as original and blanks a site-wide boilerplate description', async () => {
  const db = fakeD1();
  seed(db);
  const s = db.sqlite;
  s.exec(`UPDATE archived_articles SET summary = '이 기사는 AI 모델의 새로운 취약점이 공개됐다는 내용을 다룬다.' WHERE article_id = 'a-in1'`);
  // 삼성 뉴스룸처럼 처음부터 원문 주소인 기사 (original_link 없음)
  s.prepare(`INSERT INTO archived_articles (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at)
    VALUES (?, 1, '보안', ?, ?, ?, '보안', '', ?, ?, ?)`).run(
    'n-1', '삼성 뉴스룸 발표', 'https://news.samsung.com/kr/abc', '삼성 뉴스룸', Date.parse('2026-11-27T03:00:00Z'), '삼성전자가 새 서비스를 공개했다고 밝혔다. 자세한 내용은 본문에.', '2026-11-27 04:00:00');
  // 같은 언론사의 다른 기사 세 건에 똑같은 사이트 소개문
  const boiler = '연합뉴스 한민족센터는 동포 관련 뉴스와 정보를 통해 동포사회의 목소리를 반영합니다.';
  for (const [id, title, seen] of [['y-1', '동포 기사 1', '2026-11-27 05:00:00'], ['y-2', '동포 기사 2', '2026-11-20 05:00:00'], ['y-3', '동포 기사 3', '2026-11-18 05:00:00']]) {
    s.prepare(`INSERT INTO archived_articles (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at, original_link)
      VALUES (?, 1, '보안', ?, ?, '연합뉴스', '보안', '', ?, ?, ?, ?)`).run(id, title, GOOGLE(id), Date.parse(seen.replace(' ', 'T') + 'Z'), boiler, seen, `https://www.yna.co.kr/${id}`);
  }
  const rows = await getDailyExportRows(db, { userId: 1, endMs: END });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId['n-1'].linkIsOriginal, true);
  assert.equal(byId['n-1'].link, 'https://news.samsung.com/kr/abc');
  assert.equal(byId['a-in2'].linkIsOriginal, false); // 변환 못 한 구글 뉴스 링크는 그대로 N
  assert.equal(byId['y-1'].summary, ''); // 사이트 소개문 → 빈 칸
  assert.match(byId['a-in1'].summary, /AI 모델의 새로운 취약점/); // 진짜 요약은 유지
});

test('backfill decodes pending links, waits before retrying, gives up after 3 failures', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET first_seen_at = datetime('now', '-1 hours')`);
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, pub_date_epoch = NULL`);
  db.sqlite.exec(`INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES (1, 2, '남의피드', '기타')`);

  const realFetch = globalThis.fetch;
  // NAS 릴레이 흉내: CBMi3 은 항상 실패, 나머지는 원문 주소 반환
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname === '/decode-batch') return new Response('not found', { status: 404 }); // 예전 릴레이: 1건씩
    const target = new URL(url).searchParams.get('url');
    if (target.includes('CBMi3')) return new Response('fail', { status: 502 });
    // 릴레이가 기사 대신 아이콘 이미지 주소를 주는 경우 → 실패로 처리돼야 함
    if (target.includes('CBMi5')) return Response.json({ url: 'https://lh3.googleusercontent.com/-DR60l=w16' });
    return Response.json({ url: `https://news.example.com/${target.match(/CBMi(\d+)/)[1]}?utm_source=x` });
  };
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' }, DECODE_PROXY_TOKEN: 't' };
  try {
    const first = await backfillOriginalLinks(env, 10);
    assert.deepEqual(pickCounts(first), { tried: 5, decoded: 3 });
    const icon = db.sqlite.prepare(`SELECT original_link FROM archived_articles WHERE article_id='b-other'`).get();
    assert.equal(icon.original_link, null);
    const row = db.sqlite.prepare(`SELECT original_link, decode_attempts FROM archived_articles WHERE article_id='a-in1'`).get();
    assert.equal(row.original_link, 'https://news.example.com/2'); // 추적 파라미터 제거
    // 실패한 기사는 바로 다시 묻지 않는다 (수집 후 2시간·4시간 간격)
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 10)), { tried: 0, decoded: 0 });
    const age = (hours) => db.sqlite.exec(`UPDATE archived_articles SET first_seen_at = datetime('now', '-${hours} hours')`);
    age(3);
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 10)), { tried: 2, decoded: 0 });
    age(5);
    await backfillOriginalLinks(env, 10);
    const failed = db.sqlite.prepare(`SELECT original_link, decode_attempts FROM archived_articles WHERE article_id='a-in2'`).get();
    assert.deepEqual({ ...failed }, { original_link: null, decode_attempts: 3 });
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 10)), { tried: 0, decoded: 0 }); // 3번 실패하면 포기
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 0)), { tried: 0, decoded: 0 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('backfill only targets fresh articles from the export user feeds collected in the last 26 hours', async () => {
  const db = fakeD1();
  seed(db);
  const now = Date.now();
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, first_seen_at = datetime('now', '-1 hours'), pub_date_epoch = ${now - 3600e3}`);
  db.sqlite.exec(`UPDATE archived_articles SET pub_date_epoch = ${now - 5 * 86400e3} WHERE article_id = 'a-in1'`); // 5일 전 발행 → 제외
  db.sqlite.exec(`UPDATE archived_articles SET first_seen_at = datetime('now', '-30 hours') WHERE article_id = 'a-old'`); // 26시간 밖 → 제외
  db.sqlite.exec(`UPDATE archived_articles SET pub_date_epoch = NULL WHERE article_id = 'a-edge'`); // 발행일 모름 → 포함
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (new URL(url).pathname === '/decode-batch') return new Response('not found', { status: 404 }); // 예전 릴레이: 1건씩
    const n = new URL(url).searchParams.get('url').match(/CBMi(\d+)/)[1];
    asked.push(n);
    return Response.json({ url: `https://news.example.com/${n}` });
  };
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' } };
  try {
    assert.deepEqual(pickCounts(await backfillOriginalLinks(env, 10)), { tried: 2, decoded: 2 });
    // b-other(다른 사용자 피드)·a-in1(5일 전 발행)·a-old(26시간 밖)는 건너뛴다
    assert.deepEqual(asked.sort(), ['3', '4']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('backfill uses the relay batch endpoint: one request for many links, saves each result', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, pub_date_epoch = NULL, first_seen_at = datetime('now', '-1 hours')`);
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init?.method, auth: init?.headers?.Authorization });
    const { urls, summary } = JSON.parse(init.body);
    assert.equal(summary, true);
    return Response.json({
      results: urls.map((u) => {
        const n = u.match(/CBMi(\d+)/)[1];
        if (n === '3') return { url: null }; // 실패한 건
        return { url: `https://news.example.com/${n}?utm_source=x`, summary: `기사 ${n}의 첫 문장입니다. 충분히 긴 설명 문구.` };
      }),
    });
  };
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' }, DECODE_PROXY_TOKEN: 't' };
  try {
    const r = await backfillOriginalLinks(env, 5, { batchSize: 2 });
    // user 1 피드 기사 4건(a-old, a-in1, a-in2, a-edge) → 2건씩 2번 요청
    assert.deepEqual({ ...r }, { tried: 4, decoded: 3, requests: 2, batch: true });
    assert.deepEqual(calls.map((c) => [c.path, c.method, c.auth]), [
      ['/decode-batch', 'POST', 'Bearer t'],
      ['/decode-batch', 'POST', 'Bearer t'],
    ]);
    const row = db.sqlite.prepare(`SELECT original_link, summary FROM archived_articles WHERE article_id='a-in1'`).get();
    assert.equal(row.original_link, 'https://news.example.com/2');
    assert.match(row.summary, /기사 2의 첫 문장/);
    const failed = db.sqlite.prepare(`SELECT original_link, decode_attempts FROM archived_articles WHERE article_id='a-in2'`).get();
    assert.deepEqual({ ...failed }, { original_link: null, decode_attempts: 1 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('backfill stops without counting attempts when a working batch relay fails mid-run', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, pub_date_epoch = NULL, first_seen_at = datetime('now', '-1 hours')`);
  let n = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    n++;
    if (n > 1) return new Response('tunnel down', { status: 530 });
    const { urls } = JSON.parse(init.body);
    return Response.json({ results: urls.map((u) => ({ url: `https://news.example.com/${u.match(/CBMi(\d+)/)[1]}` })) });
  };
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' } };
  try {
    const r = await backfillOriginalLinks(env, 5, { batchSize: 2 });
    assert.deepEqual({ ...r }, { tried: 2, decoded: 2, requests: 2, batch: true });
    const untouched = db.sqlite.prepare(`SELECT COUNT(*) c FROM archived_articles WHERE original_link IS NULL AND decode_attempts = 0 AND feed_id = 1`).get();
    assert.equal(untouched.c, 2); // 실패한 묶음의 기사는 시도 횟수가 그대로
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('sendDailyExport skips when not configured and posts token + rows when configured', async () => {
  const db = fakeD1();
  seed(db);
  assert.deepEqual(await sendDailyExport({ DB: db }, { endMs: END }), { skipped: 'NOT_CONFIGURED' });

  const realFetch = globalThis.fetch;
  let posted;
  globalThis.fetch = async (url, init) => {
    posted = { url, body: JSON.parse(init.body) };
    return Response.json({ ok: true, appended: 2 });
  };
  try {
    const r = await sendDailyExport({ DB: db, EXPORT_WEBHOOK_URL: 'https://script.google.com/x/exec', EXPORT_WEBHOOK_TOKEN: 'secret' }, { endMs: END });
    assert.equal(r.sent, 2);
    assert.equal(r.originalLinks, 1);
    assert.equal(posted.body.token, 'secret');
    assert.equal(posted.body.exportDate, '2026-11-28');
    assert.equal(posted.body.rows.length, 2);

    globalThis.fetch = async () => Response.json({ ok: false, error: 'BAD_TOKEN' });
    await assert.rejects(
      sendDailyExport({ DB: db, EXPORT_WEBHOOK_URL: 'https://x/exec', EXPORT_WEBHOOK_TOKEN: 'bad' }, { endMs: END }),
      /BAD_TOKEN/
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('intraday (readyOnly) export holds back fresh articles still waiting for link decoding', async () => {
  const db = fakeD1();
  seed(db);
  const ins = db.sqlite.prepare(`INSERT INTO archived_articles
      (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at, original_link, decode_attempts)
      VALUES (?, 1, '보안', ?, ?, '보안뉴스', '보안', '', ?, '요약', ?, NULL, ?)`);
  // 기준 시각 22:00 UTC 직전 수집(1시간 안): 변환 대기 중(보류) / 3번 실패해 포기(보냄)
  ins.run('n-wait', '방금 수집, 변환 대기', GOOGLE(6), Date.parse('2026-11-27T21:10:00Z'), '2026-11-27 21:40:00', 0);
  ins.run('n-gaveup', '방금 수집, 변환 포기', GOOGLE(7), Date.parse('2026-11-27T20:30:00Z'), '2026-11-27 21:00:00', 3);

  const all = await getDailyExportRows(db, { userId: 1, endMs: END });
  assert.deepEqual(all.map((r) => r.id).sort(), ['a-in1', 'a-in2', 'n-gaveup', 'n-wait']);

  const ready = await getDailyExportRows(db, { userId: 1, endMs: END, readyOnly: true });
  // a-in1: 원문 링크 있음 / a-in2: 수집 10시간 지남(변환 못 했어도 보냄, 기준 1시간) / n-gaveup: 포기 / n-wait: 다음 번에
  assert.deepEqual(ready.map((r) => r.id).sort(), ['a-in1', 'a-in2', 'n-gaveup']);
});

test('06:30 export includes articles collected in the same run (cut at export time, not 06:30:00)', async () => {
  const sched = Date.parse('2026-12-07T21:30:00Z'); // 06:30 KST
  const end = dailyExportEndMs(sched, sched + 75 * 1000);
  assert.equal(end, sched + 75 * 1000);
  assert.equal(dailyExportEndMs(sched, sched - 1000), sched); // 시계가 이르면 예정 시각
  const db = fakeD1();
  db.sqlite.exec(`INSERT INTO feeds (id, title, type, rss_url, category) VALUES (7, 'TechCrunch', 'RSS', 'https://techcrunch.com/feed/', '외신 IT')`);
  db.sqlite.exec(`INSERT INTO user_feeds (user_id, feed_id, title, category) VALUES (1, 7, 'TechCrunch', '외신 IT')`);
  db.sqlite.exec(`INSERT INTO archived_articles (article_id, feed_id, feed_title, title, link, source, category, pub_date, pub_date_epoch, summary, first_seen_at, last_seen_at)
    VALUES ('nv1', 7, 'TechCrunch', 'Nvidia secret deal', 'https://techcrunch.com/x', 'TechCrunch', '외신 IT', '', ${sched - 7 * 60 * 1000}, '', '2026-12-07 21:30:47', '2026-12-07 21:30:47')`);
  const ids = async (endMs) => (await getDailyExportRows(db, { userId: 1, endMs })).map((r) => r.id);
  assert.deepEqual(await ids(sched), []); // 예전: 빠짐
  assert.deepEqual(await ids(end), ['nv1']);
});

test('backfill does not count attempts when the relay is down from the first batch', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, pub_date_epoch = NULL, first_seen_at = datetime('now', '-1 hours')`);
  const realFetch = globalThis.fetch;
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' } };
  try {
    for (const down of [() => new Response('tunnel down', { status: 530 }), () => Promise.reject(new TypeError('fetch failed'))]) {
      let n = 0;
      globalThis.fetch = async () => (n++, down());
      const r = await backfillOriginalLinks(env, 5, { batchSize: 2 });
      assert.deepEqual({ ...r }, { tried: 0, decoded: 0, requests: 1, batch: false });
      assert.equal(n, 1);
    }
    const attempted = db.sqlite.prepare('SELECT COUNT(*) c FROM archived_articles WHERE decode_attempts > 0').get();
    assert.equal(attempted.c, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('backfill falls back to single requests only for an old relay without the batch endpoint (404)', async () => {
  const db = fakeD1();
  seed(db);
  db.sqlite.exec(`UPDATE archived_articles SET original_link = NULL, pub_date_epoch = NULL, first_seen_at = datetime('now', '-1 hours')`);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/decode-batch') return new Response('not found', { status: 404 });
    return Response.json({ url: `https://news.example.com/${u.searchParams.get('url').match(/CBMi(\d+)/)[1]}` });
  };
  const env = { DB: db, RSS_CACHE: { get: async () => 'https://relay.example/decode' } };
  try {
    const r = await backfillOriginalLinks(env, 10, { batchSize: 2 });
    assert.deepEqual({ ...r }, { tried: 4, decoded: 4, requests: 5, batch: false });
  } finally {
    globalThis.fetch = realFetch;
  }
});
