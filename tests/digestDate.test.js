import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDigestDate } from '../src/utils/digestDate.js';

// KST = UTC+9. 2026-11-12(목), 11-13(금), 11-16(월)
// 마감: 그날 23:59 KST (2026-12-07 변경, 이전엔 오전 10시)

test('scraps from 00:00 to 23:59 KST belong to that day digest', () => {
  assert.equal(computeDigestDate('2026-11-11T15:00:00Z'), '2026-11-12'); // 목 00:00 KST
  assert.equal(computeDigestDate('2026-11-12T00:59:00Z'), '2026-11-12'); // 목 09:59 KST
  assert.equal(computeDigestDate('2026-11-12T01:00:00Z'), '2026-11-12'); // 목 10:00 KST (예전 마감 시각)
  assert.equal(computeDigestDate('2026-11-12T07:30:00Z'), '2026-11-12'); // 목 16:30 KST
  assert.equal(computeDigestDate('2026-11-12T14:59:59Z'), '2026-11-12'); // 목 23:59:59 KST
});

test('scraps after midnight KST go to the next day', () => {
  assert.equal(computeDigestDate('2026-11-12T15:00:00Z'), '2026-11-13'); // 금 00:00 KST
});

test('weekends follow the same rule (no carry-over to Monday)', () => {
  assert.equal(computeDigestDate('2026-11-13T14:59:00Z'), '2026-11-13'); // 금 23:59 KST
  assert.equal(computeDigestDate('2026-11-14T03:00:00Z'), '2026-11-14'); // 토 12:00 KST
  assert.equal(computeDigestDate('2026-11-15T14:00:00Z'), '2026-11-15'); // 일 23:00 KST
});
