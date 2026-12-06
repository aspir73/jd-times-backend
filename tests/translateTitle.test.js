import test from 'node:test';
import assert from 'node:assert/strict';
import { isForeignTitle, translateTitleIfForeign } from '../src/utils/translateTitle.js';

test('foreign title detection', () => {
  assert.equal(isForeignTitle('Google brings Gemini to Nest speakers - The Verge'), true);
  assert.equal(isForeignTitle('삼성전자, AI 홈 공개'), false);
  assert.equal(isForeignTitle('[외신] 구글, Gemini 출시'), false);
  assert.equal(isForeignTitle('2026'), false);
});

test('translates foreign titles, strips the source suffix, falls back on failure', async () => {
  let sent;
  const ai = { run: async (model, input) => ((sent = input), { translated_text: '구글, 네스트 스피커에 제미나이 도입' }) };
  assert.equal(
    await translateTitleIfForeign(ai, 'Google brings Gemini to Nest speakers - The Verge'),
    '[외신] 구글, 네스트 스피커에 제미나이 도입'
  );
  assert.equal(sent.text, 'Google brings Gemini to Nest speakers');
  assert.equal(sent.target_lang, 'ko');
  assert.equal(await translateTitleIfForeign(ai, '삼성전자 소식'), '삼성전자 소식');
  const broken = { run: async () => { throw new Error('down'); } };
  assert.equal(await translateTitleIfForeign(broken, 'Apple news'), 'Apple news');
  const english = { run: async () => ({ translated_text: 'still english' }) };
  assert.equal(await translateTitleIfForeign(english, 'Apple news'), 'Apple news');
  assert.equal(await translateTitleIfForeign(undefined, 'Apple news'), 'Apple news');
});
