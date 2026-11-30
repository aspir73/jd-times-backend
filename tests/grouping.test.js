import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreClusterHotness } from '../src/grouping.js';

function makeCluster({ source = '뉴시스', pubDate, relatedCount = 0 } = {}) {
  return {
    primaryArticle: { source, pubDate },
    relatedArticles: Array.from({ length: relatedCount }, (_, i) => ({ articleId: `r${i}` })),
  };
}

test('more outlets covering the same story outweighs a single credible/recent one', () => {
  const now = new Date().toISOString();
  const widelyCovered = makeCluster({ source: '뉴시스', pubDate: now, relatedCount: 5 });
  const exclusiveButTopTier = makeCluster({ source: '연합뉴스', pubDate: now, relatedCount: 0 });

  assert.ok(
    scoreClusterHotness(widelyCovered) > scoreClusterHotness(exclusiveButTopTier),
    '보도 범위(여러 매체가 같이 다룸)가 핫함 점수에서 가장 큰 비중을 가져야 한다'
  );
});

test('within equal coverage, a more credible source scores higher', () => {
  const now = new Date().toISOString();
  const topTier = makeCluster({ source: '연합뉴스', pubDate: now, relatedCount: 1 });
  const lowerTier = makeCluster({ source: '뉴시스', pubDate: now, relatedCount: 1 });

  assert.ok(scoreClusterHotness(topTier) > scoreClusterHotness(lowerTier));
});

test('within equal coverage and source, older articles score lower (recency decays within the window)', () => {
  const windowHours = 12;
  const fresh = makeCluster({ pubDate: new Date().toISOString(), relatedCount: 1 });
  const stale = makeCluster({
    pubDate: new Date(Date.now() - 10 * 60 * 60 * 1000).toISOString(),
    relatedCount: 1,
  });

  assert.ok(
    scoreClusterHotness(fresh, { recencyWindowHours: windowHours }) >
      scoreClusterHotness(stale, { recencyWindowHours: windowHours })
  );
});

test('an unparseable pubDate does not throw and still scores using coverage/credibility', () => {
  const cluster = makeCluster({ pubDate: 'not-a-date', relatedCount: 2 });
  assert.doesNotThrow(() => scoreClusterHotness(cluster));
  assert.ok(Number.isFinite(scoreClusterHotness(cluster)));
});
