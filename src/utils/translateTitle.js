/**
 * 스크랩할 때 외신(한글이 없는 영문) 제목을 한국어로 번역한다 (2026-12-06 사용자 요청 — 메시지로 복사할 때 번역 제목이 나가도록).
 * Workers AI 번역 모델(m2m100)을 쓰고, 번역 제목 앞에 Top 10과 같은 '[외신] '을 붙인다.
 * 실패하거나 결과가 이상하면 원래 제목을 그대로 돌려준다 (스크랩 자체는 막지 않음).
 */
const MODEL = '@cf/meta/m2m100-1.2b';
const HANGUL = /[가-힣]/;
const LATIN = /[A-Za-z]{2,}/;

/** 번역 대상인 외신 제목인지: 한글이 하나도 없고 영문 단어가 있음 */
export function isForeignTitle(title) {
  const t = String(title || '');
  return !HANGUL.test(t) && LATIN.test(t);
}

/** 구글 뉴스 제목 끝의 ' - 언론사' 꼬리를 떼어 번역 품질을 높인다 */
function stripSourceSuffix(title) {
  return String(title).replace(/\s+[-–—|]\s+[^-–—|]{2,40}$/, '').trim();
}

/**
 * @param {Ai|undefined} ai - env.AI
 * @returns {Promise<string>} 번역된 제목('[외신] …') 또는 원래 제목
 */
export async function translateTitleIfForeign(ai, title) {
  if (!ai || !isForeignTitle(title)) return title;
  try {
    const result = await ai.run(MODEL, {
      text: stripSourceSuffix(title),
      source_lang: 'en',
      target_lang: 'ko',
    });
    const translated = String(result?.translated_text || '').trim();
    if (!translated || !HANGUL.test(translated)) return title;
    return `[외신] ${translated}`;
  } catch {
    return title;
  }
}
