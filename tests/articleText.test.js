import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanLeadSummary, isJunkArticleUrl, isJunkTitle } from '../src/utils/articleText.js';
import { parseRssItems } from '../src/rss.js';

test('junk titles: only the outlet name or domain', () => {
  assert.equal(isJunkTitle('- AI Business', 'AI Business'), true);
  assert.equal(isJunkTitle('- aibusiness.com', 'AI Business'), true);
  assert.equal(isJunkTitle('', 'X'), true);
  assert.equal(isJunkTitle('OpenAI launches new agent platform', 'AI Business'), false);
  assert.equal(isJunkTitle('삼성전자, AI 홈 공개', '전자신문'), false);
});

test('junk article urls: bot challenge, photo popup, static files', () => {
  assert.equal(isJunkArticleUrl('https://aibusiness.com/cdn-cgi/challenge-platform/scripts/jsd/main.js?ray=1'), true);
  assert.equal(isJunkArticleUrl('https://www.etnews.com/tools/image_popup.html?v=abc'), true);
  assert.equal(isJunkArticleUrl('https://example.com/logo.png'), true);
  assert.equal(isJunkArticleUrl('https://www.etnews.com/20261205000123'), false);
  assert.equal(isJunkArticleUrl('https://news.example.com/articleView.html?idxno=1'), false);
  assert.equal(isJunkArticleUrl(''), false);
});

test('lead summary: strips datelines and bylines, drops non-article blurbs', () => {
  const body = '인공지능(AI) 기술 발전으로 기존 암호체계에 대한 보안 위협이 부각되고 있다';
  assert.equal(cleanLeadSummary(`[서울=뉴시스] 박주연 기자 = ${body}`), body);
  assert.equal(cleanLeadSummary(`(서울=연합뉴스) 홍길동·김철수 기자 = ${body}`), body);
  assert.equal(cleanLeadSummary(`【서울=뉴시스】${body}`), body);
  assert.equal(cleanLeadSummary(`[아이뉴스24 홍길동 기자] ${body}`), body);
  assert.equal(cleanLeadSummary(`홍길동 기자 hong@example.com ${body}`), body);
  assert.equal(cleanLeadSummary(`Phoebe SeersㆍLawrence White${body}`), body);
  assert.equal(cleanLeadSummary(`[서울=뉴시스]권지원 박선정 기자 = ${body}`), body);
  assert.equal(cleanLeadSummary(`[사진=미국 국가안보국(NSA)][디지털데일리 이상일기자] ${body}`), body);
  assert.equal(cleanLeadSummary(`[사건의내막/문홍철기자]=${body}`), body);
  assert.equal(cleanLeadSummary('-- 소식통 링크: https://tinyurl.com/x-- 참고: 로이터는 이 기사의 내용을 확인하지 않았으며'), '');
  assert.equal(cleanLeadSummary('칸kharn 독자 여러분, 올 한 해 정말 수고 많으셨습니다. 2026년 마지막 호를 발행하며'), '');
  assert.equal(cleanLeadSummary('Listen to a recap of the top stories of the day from 9to5Mac. 9to5Mac Daily is'), '');
  assert.equal(cleanLeadSummary(body), body);
  const ransom = 'Inc Ransom이라는 랜섬웨어 단체가 엔비디아의 기밀 데이터 650GB를 빼냈다고 주장했다.';
  assert.equal(cleanLeadSummary(ransom), ransom);
  assert.equal(cleanLeadSummary('Apple announced a new HomePod with Siri powered by Gemini today.'), 'Apple announced a new HomePod with Siri powered by Gemini today.');
  assert.equal(cleanLeadSummary('[서울=뉴시스] 짧음'), '');
});

test('parseRssItems drops junk items', () => {
  const xml = `<rss><channel>
    <item><title>- AI Business</title><link>https://news.google.com/a</link><source>AI Business</source></item>
    <item><title>OpenAI ships agents - AI Business</title><link>https://news.google.com/b</link><source>AI Business</source></item>
  </channel></rss>`;
  const items = parseRssItems(xml, { id: 1, title: 'AI Business' });
  assert.deepEqual(items.map((i) => i.title), ['OpenAI ships agents']);
});
