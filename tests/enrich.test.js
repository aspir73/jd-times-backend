import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../apps-script/JDTimesEnrich.gs', import.meta.url), 'utf8');

function load() {
  const ctx = {
    console,
    Logger: { log() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => null }) },
    Utilities: { formatDate: () => '2026-12-14 12:00', sleep() {} },
  };
  vm.createContext(ctx);
  vm.runInContext(`${source}\nthis.ENRICH = ENRICH;`, ctx);
  return ctx;
}
const plain = (x) => JSON.parse(JSON.stringify(x));

test('mergeKey_: 날짜만 다른 키와 한 글자 오타 키를 합친다', () => {
  const { mergeKey_ } = load();
  const recent = [{ key: '삼성전자-글로벌전략회의개최-261213' }, { key: '애플-아이폰17출시행사-261213' }, { key: '넷플릭스-구독요금인상발표-261213' }];
  assert.equal(mergeKey_('삼성전자-글로벌전략회의개큰-261213', recent), '삼성전자-글로벌전략회의개최-261213');
  assert.equal(mergeKey_('삼성전자-글로벌전략회의개최-261214', recent), '삼성전자-글로벌전략회의개최-261213');
  // 모델 번호, 반대 뜻, 다른 주체, 기간 밖은 합치지 않는다
  assert.equal(mergeKey_('애플-아이폰18출시행사-261213', recent), '애플-아이폰18출시행사-261213');
  assert.equal(mergeKey_('넷플릭스-구독요금인하발표-261213', recent), '넷플릭스-구독요금인하발표-261213');
  assert.equal(mergeKey_('LG전자-글로벌전략회의개최-261213', recent), 'LG전자-글로벌전략회의개최-261213');
  assert.equal(mergeKey_('삼성전자-글로벌전략회의개큰-261230', recent), '삼성전자-글로벌전략회의개큰-261230');
});

test('checkNumbers_: 본문에 없는 숫자가 든 줄만 뺀다', () => {
  const { checkNumbers_ } = load();
  const body = 'The company raised $1.2 billion and shipped 123,456 units, up 45.3% on December 14. It plans 3 stages.';
  const lines = [
    '핵심: 12억 달러 조달, 약 12만 대 출하',
    '새로운 점: 2026년 12월 기준 45% 증가, 3단계 계획',
    '근거: 조사 표본 2,800명',
    '핵심: 점유율 67% 달성',
  ];
  assert.deepEqual(plain(checkNumbers_(lines, body)), [lines[0], lines[1]]);
});

const row = (id, title, collected = '2026-12-14 10:00') =>
  [collected, collected, 'ZDNet Korea', 'IT / 테크 매체', 'ZDNet', title, `https://example.com/${id}`, 'Y', '', id];
const answer = (id, key, line) => ({
  id, one_line: line, companies: '삼성전자', theme: '홈 AI·스마트홈', signal: '기타', type: '발표',
  relevance: 3, product_event: '', stage: '발표', event_key: key, bullets: [],
});

function fakeSheet(rows) {
  const data = [new Array(23).fill(''), ...rows.map((r) => [...r, ...new Array(23 - r.length).fill('')])];
  const sheet = {
    data,
    getName: () => '2026-12',
    getLastRow: () => data.length,
    getRange(r, c, nr = 1, nc = 1) {
      const get = () => Array.from({ length: nr }, (_, i) => data[r - 1 + i].slice(c - 1, c - 1 + nc));
      const range = {
        getValues: get,
        getDisplayValues: get,
        setValues(v) { v.forEach((line, i) => line.forEach((x, j) => { data[r - 1 + i][c - 1 + j] = x; })); return range; },
        setNumberFormat: () => range,
        setFontWeight: () => range,
        setBackground: () => range,
      };
      return range;
    },
  };
  return sheet;
}

test('enrichTab_: 같은 사건은 대표 1건만 원문을 읽는다', () => {
  const ctx = load();
  const rows = [
    row('a1', '삼성전자 글로벌 전략회의 개최'),
    row('a2', '삼성전자, 글로벌 전략회의 열어'),
    row('b1', '삼성전자 스마트싱스 신기능 공개'),
  ];
  const sheet = fakeSheet(rows);
  const keys = { a1: '삼성전자-글로벌전략회의개최-261213', a2: '삼성전자-글로벌전략회의개큰-261213', b1: '삼성전자-스마트싱스신기능공개-261214' };
  const answers = () => Object.fromEntries(rows.map((r) => [r[9], answer(r[9], keys[r[9]], r[5])]));
  const opened = [];
  ctx.fetchBodies_ = (urls) => urls.map((u) => { opened.push(u.split('/').pop()); return '본문 '.repeat(300); });
  ctx.askGemini_ = (key, model, prompt, n, withPaywall) => {
    const res = answers();
    if (withPaywall) Object.values(res).forEach((a) => { a.bullets = ['핵심: 새 기능을 발표', '근거: 공식 발표']; a.paywall = false; a.body_quality = '충실'; });
    return res;
  };
  const props = { getProperty: (k) => (k === 'ENRICH_NEXT_ROW_2026-12' ? '2' : null), setProperty() {}, deleteProperty() {} };
  const stats = { nonIt: 0, it: 0, opened: 0, read: 0, paywall: 0, failed: 0, errors: 0 };
  ctx.enrichTab_(sheet, props, Date.now(), stats, { check() {}, canSpendOnBodies: () => true });

  assert.deepEqual(opened.sort(), ['a1', 'b1']);
  assert.equal(stats.sameEvent, 1);
  const C = ctx.ENRICH.FIRST_COL - 1;
  const col = (i, name) => sheet.data[i][C + ctx.ENRICH.COL[name]];
  assert.equal(col(1, 'BULLETS'), '• 핵심: 새 기능을 발표\n• 근거: 공식 발표');
  assert.equal(col(1, 'QUALITY'), '충실');
  assert.equal(col(2, 'STATUS'), '안 엶');
  assert.equal(col(2, 'QUALITY'), '');
  assert.equal(col(2, 'KEY'), col(1, 'KEY'));

  // 보충에서도 대표가 있는 사건은 다시 열지 않는다
  const matchRivals = ctx.buildRivalMatcher_(props);
  const matchOwn = ctx.buildMatcher_(ctx.ENRICH.OWN);
  assert.deepEqual(plain(ctx.pickBackfillRows_(sheet.data.slice(1), '2026-12-13 00:00', matchRivals, matchOwn)), []);
});

test('pickBackfillRows_: 대표가 실패하면 같은 사건에서 1건만 다시 고른다', () => {
  const ctx = load();
  const k = '삼성전자-글로벌전략회의개최-261213';
  const done = (id, status) => [...row(id, '삼성전자 글로벌 전략회의 개최'), '2026-12-14 10:05', '삼성전자 회의', '삼성전자',
    '업계·시장 일반', '기타', '발표', '3', '', '해당 없음', k, status, ''];
  const v = [done('a1', '실패'), done('a2', '안 엶'), done('a3', '안 엶')];
  const props = { getProperty: () => null };
  const picks = ctx.pickBackfillRows_(v, '2026-12-13 00:00', ctx.buildRivalMatcher_(props), ctx.buildMatcher_(ctx.ENRICH.OWN));
  assert.equal(picks.length, 1);
});

test('qualityOf_: 원문 품질(W) 값', () => {
  const { qualityOf_ } = load();
  const long = '가'.repeat(800);
  assert.equal(qualityOf_('읽음', { body_quality: '충실' }, long), '충실');
  assert.equal(qualityOf_('읽음', { body_quality: '광고 위주' }, long), '광고 위주');
  assert.equal(qualityOf_('읽음', { body_quality: '부실' }, long), '부실');
  // 본문이 짧으면 모델이 충실이라 해도 부실, 광고 위주는 그대로
  assert.equal(qualityOf_('읽음', { body_quality: '충실' }, '가'.repeat(300)), '부실');
  assert.equal(qualityOf_('읽음', { body_quality: '광고 위주' }, '가'.repeat(300)), '광고 위주');
  // 모델이 값을 안 줬거나 이상한 값이면 근거 없이 충실로 적지 않는다
  assert.equal(qualityOf_('읽음', {}, long), '');
  assert.equal(qualityOf_('읽음', { body_quality: '좋음' }, long), '');
  // 유료·열기 실패·읽지 않은 행
  assert.equal(qualityOf_('유료', { paywall: true }, long), '유료');
  assert.equal(qualityOf_('실패', undefined, undefined), '열기 실패');
  assert.equal(qualityOf_('실패', undefined, long), ''); // 본문은 받았지만 모델 호출이 실패
  assert.equal(qualityOf_('안 엶', undefined, undefined), '');
  assert.equal(qualityOf_(undefined, undefined, undefined), '');
});
