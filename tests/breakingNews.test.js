import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pickRepresentative, sameCompanyIncident, pickBreaking, classify, detectBreaking, getBreaking, titleTokens, sameEvent } from '../src/breakingNews.js';

const NOW = Date.parse('2026-12-07T04:10:00Z');
const art = (id, title, source, minutesAgo = 30, category = 'IT기술') => ({
  articleId: id, title, link: `https://x/${id}`, source, category, firstSeenMs: NOW - minutesAgo * 60000,
});

test('classify: work-related breaking items only, no stock-price stories', () => {
  assert.ok(classify('[속보] 삼성전자, 美 냉각업체 인수'));
  assert.ok(classify('[긴급] LG CNS 클라우드PC 해킹 의심'));
  assert.equal(classify('[속보] 서울 지하철 2호선 운행 재개'), null); // 업무 무관
  assert.equal(classify('[속보] 삼성전자 주가 5% 급등'), null); // 주가 기사
  assert.equal(classify('삼성전자, 새 갤럭시 출시'), null); // 표시·사건 없음
});

test('same-event grouping ignores generic company/topic words', () => {
  assert.ok(sameEvent(titleTokens('NHN클라우드 광주 데이터센터 해킹'), titleTokens('NHN클라우드, 광주리전 해킹…GPU 취약점')));
  assert.equal(sameEvent(titleTokens('기업 내 섀도 AI 보안 비상'), titleTokens('KISA, 중소기업 AI 보안 지원 확대')), false);
});

test('pickBreaking: marker story or multi-outlet incident; one outlet without marker is not enough', () => {
  assert.equal(pickBreaking([art('a', 'LG CNS 클라우드PC 해킹 정황', '데일리시큐')], { now: NOW }), null);
  const b = pickBreaking(
    [
      art('a', 'NHN클라우드 광주 데이터센터 해킹', '뉴시스', 20),
      art('b', 'NHN클라우드 광주리전 해킹…GPU 취약점 악용', '디지털데일리', 40),
      art('c', 'NHN클라우드, 광주 데이터센터 해킹 당해', '경향신문', 50),
      art('g1', 'NHN클라우드 광주 데이터센터 해킹 피해 확인', '매체1', 15),
      art('g2', 'NHN클라우드 광주 데이터센터 해킹 정황 포착', '매체2', 16),
      art('g3', 'NHN클라우드 광주리전 해킹 사고 인정', '매체3', 17),
      art('g4', 'NHN클라우드 광주 데이터센터 해킹 사과', '매체4', 18),
      art('g5', 'NHN클라우드 광주 데이터센터 해킹 조사 착수', '매체5', 19),
      art('d', '삼성전자 새 TV 공개', '전자신문', 10),
      art('e', 'NHN클라우드 해킹 커뮤니티 글', '클리앙', 10, 'IT 커뮤니티'),
      art('f', 'NHN클라우드 광주 해킹 소식', 'GeekNews', 10, 'IT / 커뮤니티'),
    ],
    { now: NOW }
  );
  assert.equal(b.outlets, 8);
  assert.ok(b.title.includes('NHN클라우드'));
  // [긴급] + 우리 회사 관련이면 1곳이어도 우선
  const c = pickBreaking(
    [art('a', 'NHN클라우드 광주 데이터센터 해킹', '뉴시스'), art('b', 'NHN클라우드 광주리전 해킹', '디지털데일리'), art('c', 'NHN클라우드 데이터센터 광주 해킹 당해', '경향신문'), art('l', '[긴급] LG CNS, 계열사 클라우드PC 해킹 의심…접속 중단', '데일리시큐', 5)],
    { now: NOW }
  );
  assert.equal(c, null); // [긴급] 표시가 있어도 1곳 보도로는 속보가 아니다
  // 3시간보다 오래된 기사는 후보가 아니다
  assert.equal(pickBreaking([art('a', '[속보] 삼성전자 냉각업체 인수', '연합', 200)], { now: NOW }), null);
});

function fakeEnv() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const prepare = (sql) => {
    const make = (params) => ({
      bind: (...p) => make(p),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    });
    return make([]);
  };
  const m = new Map();
  return {
    sqlite,
    DB: { prepare },
    RSS_CACHE: { get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => void m.set(k, v) },
  };
}
const insert = (env, id, title, source, minutesAgo) =>
  env.sqlite
    .prepare(`INSERT INTO archived_articles (article_id, title, link, source, category, first_seen_at) VALUES (?, ?, ?, ?, 'IT기술', datetime('now', ?))`)
    .run(id, title, `https://x/${id}`, source, `-${minutesAgo} minutes`);

test('detectBreaking: notifies a new event once, then only updates the card', async () => {
  const env = fakeEnv();
  const pushes = [];
  const notify = async (p) => (pushes.push(p), { sent: 1 });
  insert(env, 'a', '[속보] NHN클라우드 광주 데이터센터 해킹', 'KBC', 30);
  // [속보] 표시가 있어도 매체 수 조건(8곳)을 채워야 한다 — 1곳만으로는 속보가 아니다
  assert.equal((await detectBreaking(env, { notify })).found, false);
  assert.equal(pushes.length, 0);
  for (let i = 1; i <= 7; i++) insert(env, `n${i}`, `NHN클라우드 광주 데이터센터 해킹 피해 확인 ${i}`, `매체${i}`, 20 - i);

  let r = await detectBreaking(env, { notify });
  assert.equal(r.isNew, true);
  assert.equal(pushes.length, 1);
  assert.ok(pushes[0].body.includes('NHN클라우드'));
  assert.equal((await getBreaking(env)).outlets, 8);

  // 같은 사건 기사가 더 들어옴 → 카드만 갱신, 알림 없음
  insert(env, 'b', 'NHN클라우드 광주리전 해킹…GPU 취약점 악용', '디지털데일리', 10);
  insert(env, 'c', 'NHN클라우드, 광주 데이터센터 해킹 당해', '경향신문', 5);
  r = await detectBreaking(env, { notify });
  assert.equal(r.updated, true);
  assert.equal(pushes.length, 1);
  assert.equal((await getBreaking(env)).outlets, 10);

  // 다른 사건 → 새 알림
  for (let i = 1; i <= 8; i++) insert(env, `l${i}`, `[긴급] LG CNS, 계열사 클라우드PC 해킹 의심…접속 중단 ${i}`, `LG매체${i}`, 1);
  r = await detectBreaking(env, { notify });
  assert.equal(r.isNew, true);
  assert.equal(pushes.length, 2);
  assert.ok((await getBreaking(env)).title.startsWith('[긴급] LG CNS'));

  // 7시간 뒤엔 카드가 내려간다
  assert.equal(await getBreaking(env, { now: Date.now() + 7 * 3600 * 1000 }), null);
});

test('breaking: legal follow-up stories are not breaking, even with a [속보] marker', async () => {
  const { classify } = await import('../src/breakingNews.js');
  assert.equal(classify("대륙아주, '삼성 자회사 기술유출 가담' 혐의 대표변호사 사임서 수리"), null);
  assert.equal(classify('반도체 기술유출 가담 혐의…대형 로펌 대표변호사 구속'), null);
  assert.equal(classify('[속보] 삼성전자 기술유출 일당 구속 기소'), null);
  assert.ok(classify('LG CNS 해킹 정황…클라우드PC 접속 중단'));
  assert.ok(classify('오픈AI CEO 전격 사임'));
});

test('pickBreaking: an old story re-collected late is not breaking (2026-12-08 Modexus case)', () => {
  const now = Date.parse('2026-12-08T04:00:00Z');
  const a = (id, title, source, seenMinAgo, pubIso) => ({
    articleId: id, title, link: `https://x/${id}`, source, category: 'IT / 기업·업계',
    firstSeenMs: now - seenMinAgo * 60000, pubDate: pubIso ? new Date(pubIso).toUTCString() : '',
  });
  const cluster = [
    a('1', '삼성전자, 20조원대 美 냉각업체 인수설에 "확정된 사항 없어"', '딜사이트', 1, '2026-12-08T01:30:00Z'),
    a('2', '삼성전자, 美 데이터센터 냉각업체 인수설에 "확정된 사항 없다"', '아이뉴스24', 140, '2026-12-07T07:33:00Z'),
    a('3', '삼성전자, 美 데이터센터 냉각업체 인수설에 "확정된 사항 없어"', '이투데이', 180, '2026-12-07T06:58:00Z'),
    a('4', '삼성전자, 미국 데이터센터 냉각업체 인수 보도 관련 미확정 입장', '톱스타뉴스', 300, '2026-12-07T06:44:00Z'),
    a('5', '삼성전자, 美 냉각업체 모덱서스 인수 임박', '뉴스핌', 180, '2026-12-07T00:13:00Z'),
  ];
  cluster.push(...[1, 2, 3, 4].map((n) => a(`x${n}`, `삼성전자, 美 냉각업체 모덱서스 인수 임박 보도 ${n}`, `매체${n}`, 200 + n, '2026-12-07T06:00:00Z')));
  assert.equal(pickBreaking(cluster, { now }), null);
  // 같은 기사들이 모두 방금 발행된 것이었다면 속보가 맞다
  const freshOnes = cluster.map((x, i) => ({ ...x, pubDate: new Date(now - (20 + i * 10) * 60000).toUTCString() }));
  assert.ok(pickBreaking(freshOnes, { now }));
  // 오래된 소식이라도 새로 [속보] 표시가 붙은 기사(새 진전)는 후보가 된다
  assert.equal(pickBreaking([...cluster, a('6', '[속보] 삼성전자, 美 냉각업체 모덱서스 인수 확정', '연합뉴스', 5, '2026-12-08T03:50:00Z')], { now }), null); // 새 진전이어도 매체 수(9곳)는 채워야 한다
});

test('classify: 영어 breaking은 머리말일 때만 속보 표시', () => {
  assert.equal(classify('Apple says EU stretched antitrust law ‘beyond breaking point’ in $2B Spotify case'), null);
  assert.equal(classify('Breaking: Samsung to buy cooling firm').marker, true);
  assert.equal(classify('[Breaking] Google cloud outage').marker, true);
});

test('classify: 당국 주문·점검·위협 경고 기사는 속보가 아님 ([속보] 표시가 있으면 예외)', () => {
  assert.equal(classify('해킹 위협 커진 보험 영업망…금감원, GA 보안 관리 고삐'), null);
  assert.equal(classify('잇단 금융권 해킹에...금감원, 보험사·GA 보안 강화 주문'), null);
  assert.ok(classify('[속보] 보험사 고객정보 해킹 유출 확인')); // 정책·경고 낱말이 없으면 통과
  assert.ok(classify('LG CNS 클라우드PC 해킹으로 접속 중단'));
});

test('classify: 해설·소문 기사는 속보가 아님, 회사 이름 없는 사고는 규모가 보여야 함', () => {
  assert.equal(classify("스마트공장 노리는 해킹…LG엔솔 사태에 車·반도체까지 K제조업 '보안 비상'"), null);
  assert.equal(classify('삼성전자, 20조원대 美 냉각업체 인수설에 "확정된 사항 없어"'), null);
  assert.ok(classify('삼성전자, 미국 모덱서스 19조원에 인수... AI인프라 시장에 선제 투자'));
  assert.equal(classify('[속보] 삼성전자 인수설 공식 확인'), null); // 소문 낱말이 있으면 표시가 있어도 제외
  assert.ok(classify('NHN클라우드 해킹 피해…외부인 무단 접속·악성코드 설치 확인'));
  const now = Date.parse('2026-12-09T05:00:00Z');
  const mk = (title, i) => ({ articleId: `a${i}`, title, link: `https://x/${i}`, source: `매체${i}`, category: 'IT / 보안', pubDate: new Date(now - 600000).toUTCString(), firstSeenMs: now - 300000 });
  const small = ['SOOP 해킹에 668명 개인정보 유출', 'SOOP 해킹 668명 개인정보 유출 확인', 'SOOP 해킹으로 668명 정보 유출', 'SOOP 해킹 668명 유출 토큰 무효화'].map(mk);
  assert.equal(pickBreaking(small, { now }), null);
  const big = ['NHN페이코 해킹 570만명 개인정보 유출', 'NHN페이코 해킹 570만명 정보 유출 확인', 'NHN페이코 해킹, 570만명 정보 유출', 'NHN페이코 해킹 570만명 유출 사과', 'NHN페이코 해킹 570만명 유출 파문', 'NHN페이코 해킹 570만명 유출 경위', 'NHN페이코 해킹 570만명 유출 조사', 'NHN페이코 해킹 570만명 유출 대응', 'NHN페이코 해킹 570만명 유출 피해', 'NHN페이코 해킹 570만명 유출 사태'].map(mk);
  assert.ok(pickBreaking(big, { now }));
});

test('대표 기사: 믿을 만한 매체의 내용이 충실한 기사를 고른다', () => {
  const rep = pickRepresentative([
    { articleId: '1', title: '[속보] 삼성화재 외부 접근', link: 'https://a/1', source: '뉴시스' },
    { articleId: '2', title: '삼성화재 업무시스템 외부 접근 정황 3건 확인', link: 'https://b/2', source: '연합뉴스', summary: '가'.repeat(200) },
    { articleId: '3', title: '삼성화재 해킹 정황', link: 'https://c/3', source: '어느블로그', summary: '가'.repeat(300) },
  ]);
  assert.equal(rep.articleId, '2');
  assert.equal(pickRepresentative([]), null);
});

test('같은 회사 사고: 표현이 달라도 회사 이름이 같으면 같은 사건', () => {
  const a = [...titleTokens('[속보]삼성화재, 업무용 시스템에 외부 비정상 접근…"개인정보 유출 없어"')];
  const b = [...titleTokens('삼성화재 “외부침해 정황 확인…정보유출 X”')];
  assert.equal(sameCompanyIncident(a, b), true);
  assert.equal(sameCompanyIncident(a, [...titleTokens('현대카드 해킹 개인정보 유출')]), false);
  assert.equal(sameCompanyIncident([...titleTokens('해킹 사고 유출')], [...titleTokens('해킹 피해 확산')]), false);
});

test('classify: 분야별 뉴스 4개 분야의 주제어도 업무 관련으로 본다', () => {
  assert.ok(classify('[속보] 앤트로픽 클로드 접속 장애')); // 빅테크·AI
  assert.ok(classify('[속보] 양자내성암호 전환 시한 앞당겨')); // 보안(암호) — 표시 + 주제어는 있지만 사고·대형 사건어 없음
  assert.ok(classify('메모리 업체 대규모 구조조정 단행')); // 업계 동향
  assert.equal(classify('[속보] 서울 지하철 2호선 운행 재개'), null);
});

test('classify: 반도체·AI칩 기사는 속보에서 제외하되 엔비디아·GPU 이름만으로는 제외하지 않는다', () => {
  assert.equal(classify('[속보] 삼성전자 반도체 공장 정전…생산 차질'), null);
  assert.equal(classify('[속보] TSMC 파운드리 공장 화재'), null);
  assert.equal(classify('SK하이닉스 HBM 공급 중단'), null);
  assert.equal(classify('[속보] 엔비디아 AI 칩 수출 차단'), null);
  assert.ok(classify('엔비디아 클라우드 서비스 해킹 사고 유출'));
});
