import test from 'node:test';
import assert from 'node:assert/strict';
import { isMkRankingUrl, parseMkRanking, parseMkArticleMeta, parseOutletFeed, isAllowedOutletUrl } from '../nas-decode-server/server.js';

const a = (idx, id, inner, cat = '테크·과학', section = '인기뉴스') =>
  `<a href="https://www.mk.co.kr/news/it/${id}" data-category_3depth="${cat}" data-section="${section}" data-idx="${idx}" data-id="${id}">${inner}</a>`;

test('MK ranking: top 10 of tech section in rank order', () => {
  const html = [
    a('002', 2, '<h3 class="news_ttl"> 둘째 </h3>'),
    a('001', 1, '<span class="text">\n"첫째" 기사\n</span>'),
    a('011', 11, '<h3 class="news_ttl">11위</h3>'),
    a('003', 3, '<span class="text">다른 분야</span>', '스포츠'),
    a('004', 4, '<span class="text">탭</span>', '테크·과학', 'tab:스포츠'),
  ].join('\n');
  assert.deepEqual(parseMkRanking(html), [
    { title: '"첫째" 기사', link: 'https://www.mk.co.kr/news/it/1' },
    { title: '둘째', link: 'https://www.mk.co.kr/news/it/2' },
  ]);
});

test('MK article meta: publish time and short description', () => {
  const html = `<meta property="og:description" content="${'가'.repeat(400)}"><meta property="article:published_time" content="2026-12-13T17:30:06+09:00">`;
  const m = parseMkArticleMeta(html);
  assert.equal(m.pubDate, '2026-12-13T08:30:06.000Z');
  assert.equal(m.summary.length, 301);
});

test('MK ranking URL and IT Chosun RSS are accepted; naive dates are KST', () => {
  assert.ok(isMkRankingUrl('https://www.mk.co.kr/news/ranking/it'));
  assert.ok(!isMkRankingUrl('https://www.mk.co.kr/news/ranking/economy'));
  assert.ok(isAllowedOutletUrl('https://it.chosun.com/rss/allArticle.xml'));
  assert.ok(!isAllowedOutletUrl('https://www.chosun.com/x.xml'));
  const xml = '<rss><channel><item><title>t</title><link>https://it.chosun.com/a</link><pubDate>2026-12-13 17:29:02</pubDate></item></channel></rss>';
  assert.equal(parseOutletFeed(xml, { now: Date.parse('2026-12-13T12:00:00Z') })[0].pubDate, '2026-12-13T08:29:02.000Z');
});

test('전자신문·데일리시큐 RSS 주소를 허용한다', async () => {
  const { isAllowedOutletUrl } = await import('../nas-decode-server/server.js');
  assert.equal(isAllowedOutletUrl('https://rss.etnews.com/Section901.xml'), true);
  assert.equal(isAllowedOutletUrl('https://www.dailysecu.com/rss/allArticle.xml'), true);
});
