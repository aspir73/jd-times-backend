import test from 'node:test';
import assert from 'node:assert/strict';
import { applyZhGlossary, applyChineseTitleTranslations, isChineseTitle, isForeignTitle, translateTitleIfForeign } from '../src/utils/translateTitle.js';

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


test('Chinese title detection', () => {
  assert.ok(isChineseTitle('华为发布鸿蒙智能家居新品'));
  assert.ok(isChineseTitle('小米 HyperOS 3 正式推送'));
  assert.equal(isChineseTitle('中, 화웨이 AI칩으로 훈련'), false); // 한글 기사
  assert.equal(isChineseTitle('Samsung unveils new TV'), false);
  assert.ok(isForeignTitle('华为发布新品'));
});

test('applyChineseTitleTranslations translates once and reuses the KV map', async () => {
  const m = new Map();
  const calls = [];
  const env = {
    RSS_CACHE: { get: async (k) => (m.has(k) ? JSON.parse(m.get(k)) : null), put: async (k, v) => void m.set(k, v) },
    AI: { run: async (_model, input) => (calls.push(input), { translated_text: '화웨이, 스마트홈 신제품 발표' }) },
  };
  const a = [{ articleId: 'x', title: '华为发布智能家居新品' }, { articleId: 'k', title: '삼성 TV' }];
  await applyChineseTitleTranslations(env, a);
  assert.equal(a[0].title, '[외신] 화웨이, 스마트홈 신제품 발표');
  assert.equal(a[0].originalTitle, '华为发布智能家居新品');
  assert.equal(a[1].title, '삼성 TV');
  assert.equal(calls[0].source_lang, 'zh');

  const b = [{ articleId: 'x', title: '华为发布智能家居新品' }];
  await applyChineseTitleTranslations(env, b);
  assert.equal(b[0].title, '[외신] 화웨이, 스마트홈 신제품 발표');
  assert.equal(calls.length, 1); // 두 번째는 번역 호출 없음
});

test('Chinese glossary maps company/product names before translation', () => {
  assert.equal(applyZhGlossary('开源鸿蒙智能硬件开发者日'), 'OpenHarmony 智能硬件开发者日');
  assert.equal(applyZhGlossary('华为鸿蒙 7 系统'), 'Huawei HarmonyOS 7 系统');
  assert.equal(applyZhGlossary('海尔净水器'), 'Haier 净水器');
});
