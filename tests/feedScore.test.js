import test from 'node:test';
import assert from 'node:assert/strict';
import { judgeFeed } from '../scripts/feed-score-rules.mjs';

test('피드 판정: 커뮤니티·새 피드는 따로, 안 쓰이면 정리 후보, 많이 모으고 거의 안 쓰이면 손볼 곳', () => {
  const f = (o) => ({ category: 'IT / 보안', age_days: 30, collected: 50, used: 1, rate: 2, ...o });
  assert.equal(judgeFeed(f({ category: 'IT / 커뮤니티', used: 0 })), 'community');
  assert.equal(judgeFeed(f({ age_days: 2, used: 0 })), 'trial');
  assert.equal(judgeFeed(f({ used: 0, rate: 0 })), 'drop');
  assert.equal(judgeFeed(f({ collected: 200, used: 2, rate: 1 })), 'tune');
  assert.equal(judgeFeed(f({ collected: 30, used: 6, rate: 20 })), 'good');
  assert.equal(judgeFeed(f({})), 'keep');
  assert.equal(judgeFeed(f({ collected: 1200, used: 10, rate: 0.8 })), 'keep');
});
