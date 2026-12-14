import test from 'node:test';
import assert from 'node:assert/strict';
import { articleIdKey, hashArticleId } from '../src/utils/hash.js';

test("기사 번호가 '?' 뒤에 있는 매체는 기사마다 ID가 다르다", async () => {
  const a = await hashArticleId('https://it.chosun.com/news/articleView.html?idxno=3000000003259');
  const b = await hashArticleId('https://it.chosun.com/news/articleView.html?idxno=3000000003260');
  assert.notEqual(a, b);
  const c = await hashArticleId('https://news.hada.io/topic?id=1&utm_source=geeknews');
  const d = await hashArticleId('https://news.hada.io/topic?id=2&utm_source=geeknews');
  assert.notEqual(c, d);
  assert.equal(c, await hashArticleId('https://news.hada.io/topic?id=1'));
});

test('그 밖의 주소는 예전과 같은 키를 쓴다 (추적 파라미터·끝 슬래시 무시)', () => {
  assert.equal(articleIdKey('https://news.google.com/rss/articles/CBMiabc?oc=5'), 'https://news.google.com/rss/articles/CBMiabc');
  assert.equal(articleIdKey(' https://appleinsider.com/a/b?utm_source=rss '), 'https://appleinsider.com/a/b');
  assert.equal(articleIdKey('https://example.com/view/?id=7'), 'https://example.com/view');
  assert.equal(articleIdKey('not a url?x=1'), 'not a url');
  assert.equal(articleIdKey(''), '');
});
