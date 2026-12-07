/**
 * 스크랩할 때 외신(한글이 없는 영문) 제목을 한국어로 번역한다 (2026-12-06 사용자 요청 — 메시지로 복사할 때 번역 제목이 나가도록).
 * Workers AI 번역 모델(m2m100)을 쓰고, 번역 제목 앞에 Top 10과 같은 '[외신] '을 붙인다.
 * 실패하거나 결과가 이상하면 원래 제목을 그대로 돌려준다 (스크랩 자체는 막지 않음).
 */
const MODEL = '@cf/meta/m2m100-1.2b';
const HANGUL = /[가-힣]/;
const LATIN = /[A-Za-z]{2,}/;
const HAN = /[一-鿿]/;
const KANA = /[぀-ヿ]/;

/** 중국어(또는 일본어) 제목인지: 한글이 없고 한자가 있음 (2026-12-07 중국 피드 추가 후 사용자 요청 — 화면에 번역 제목) */
export function isChineseTitle(title) {
  const t = String(title || '');
  return !HANGUL.test(t) && HAN.test(t);
}

/** 번역 대상인 외신 제목인지: 한글이 하나도 없고 영문 단어나 한자가 있음 */
export function isForeignTitle(title) {
  const t = String(title || '');
  return !HANGUL.test(t) && (LATIN.test(t) || HAN.test(t));
}

// 번역 모델이 회사·제품 이름을 엉뚱하게 옮겨서(鸿蒙 → '몬', 华为 → '하와이', 海尔 → '헤일') 번역 전에 영문 이름으로 바꿔 둔다.
// 긴 이름부터 바꿔야 '开源鸿蒙'이 '开源' + 'HarmonyOS'로 쪼개지지 않는다.
const ZH_GLOSSARY = [
  ['开源鸿蒙', 'OpenHarmony'], ['鸿蒙智行', 'HIMA'], ['鸿蒙', 'HarmonyOS'], ['澎湃OS', 'HyperOS'], ['澎湃 OS', 'HyperOS'],
  ['华为', 'Huawei'], ['小米', 'Xiaomi'], ['海尔', 'Haier'], ['海信', 'Hisense'], ['美的', 'Midea'], ['格力', 'Gree'],
  ['小度', 'Xiaodu'], ['百度', 'Baidu'], ['阿里巴巴', 'Alibaba'], ['阿里云', 'Alibaba Cloud'], ['阿里', 'Alibaba'],
  ['腾讯', 'Tencent'], ['字节跳动', 'ByteDance'], ['豆包', 'Doubao'], ['通义千问', 'Qwen'], ['通义', 'Qwen'],
  ['深度求索', 'DeepSeek'], ['智谱', 'Zhipu'], ['月之暗面', 'Moonshot AI'], ['荣耀', 'Honor'], ['联想', 'Lenovo'],
  ['石头科技', 'Roborock'], ['追觅', 'Dreame'], ['科沃斯', 'Ecovacs'], ['云鲸', 'Narwal'], ['萤石', 'EZVIZ'],
  ['涂鸦智能', 'Tuya'], ['三星', 'Samsung'], ['苹果', 'Apple'], ['谷歌', 'Google'], ['亚马逊', 'Amazon'],
  ['微软', 'Microsoft'], ['英伟达', 'Nvidia'], ['台积电', 'TSMC'], ['中芯国际', 'SMIC'], ['比亚迪', 'BYD'],
  ['全屋智能', 'whole-home smart home'], ['智能家居', 'smart home'], ['大模型', 'large AI model'], ['智能体', 'AI agent'],
];

/** 중국어 제목의 고유명사를 영문으로 바꿔 둔다 (번역 품질용) */
export function applyZhGlossary(text) {
  let out = String(text || '');
  for (const [zh, en] of ZH_GLOSSARY) out = out.split(zh).join(` ${en} `);
  return out.replace(/\s{2,}/g, ' ').trim();
}

function sourceLang(title) {
  if (KANA.test(title)) return 'ja';
  if (HAN.test(title)) return 'zh';
  return 'en';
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
    const lang = sourceLang(title);
    const text = stripSourceSuffix(title);
    const result = await ai.run(MODEL, {
      text: lang === 'zh' ? applyZhGlossary(text) : text,
      source_lang: lang,
      target_lang: 'ko',
    });
    const translated = String(result?.translated_text || '').trim();
    if (!translated || !HANGUL.test(translated)) return title;
    // 중국어 기사는 '[중국]', 나머지 외신은 '[외신]' (2026-12-07 사용자 요청)
    return `${lang === 'zh' ? '[중국]' : '[외신]'} ${translated}`;
  } catch {
    return title;
  }
}

// ───── 중국어 기사 제목을 화면·아카이브에 번역해서 보여 주기 ─────
// 번역 결과는 KV 한 키(기사ID → 번역 제목)에 모아 둬서, 같은 기사를 다시 번역하지 않고 요청당 KV 읽기도 1번이다.
const MAP_KEY = 'title_ko:v3'; // v1은 고유명사 사전 적용 전, v2는 '[외신]' 태그 번역 (2026-12-07)
const MAP_MAX = 1500;

/**
 * articles 안의 중국어 제목을 번역 제목('[중국] …')으로 바꾼다 (제자리 수정, 원제는 originalTitle).
 * 아직 번역 안 된 제목은 최대 maxNew건만 새로 번역한다 (나머지는 다음 요청·수집 때).
 */
export async function applyChineseTitleTranslations(env, articles, { maxNew = 8 } = {}) {
  const targets = (articles || []).filter((a) => a?.articleId && isChineseTitle(a.title));
  if (!targets.length || !env.RSS_CACHE) return { translated: 0, cached: 0 };
  const map = (await env.RSS_CACHE.get(MAP_KEY, 'json')) || {};
  const missing = [...new Map(targets.filter((a) => !map[a.articleId]).map((a) => [a.articleId, a])).values()].slice(0, maxNew);
  let added = 0;
  if (missing.length && env.AI) {
    const results = await Promise.all(missing.map((a) => translateTitleIfForeign(env.AI, a.title)));
    missing.forEach((a, i) => {
      if (results[i] !== a.title) {
        map[a.articleId] = results[i];
        added += 1;
      }
    });
    if (added) {
      const entries = Object.entries(map);
      await env.RSS_CACHE.put(MAP_KEY, JSON.stringify(Object.fromEntries(entries.slice(-MAP_MAX))));
    }
  }
  let cached = 0;
  for (const a of targets) {
    const ko = map[a.articleId];
    if (!ko) continue;
    a.originalTitle = a.title;
    a.title = ko;
    cached += 1;
  }
  return { translated: added, applied: cached };
}
