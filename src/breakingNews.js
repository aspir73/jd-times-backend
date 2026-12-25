/**
 * 긴급 속보 감지 (2026-12-07 사용자 요청: 꼭 볼 기사 맨 위 긴급 속보 1건 + 폰 푸시 알림).
 *
 * - 매시 정각 Cron(새 Cron 없음)과 아침 30분 수집 Cron이 끝날 때마다 최근 수집 기사에서 1건을 고른다.
 *   수집하지 않는 시각에는 속보 검색 1개만 따로 받아 함께 본다(외부 요청 1개).
 * - 범위는 업무 관련만: 삼성·LG, 스마트홈·홈AI, 클라우드·데이터센터, 빅테크·중국 AI, 대형 해킹·유출·장애.
 * - 조건: 제목에 [속보]/[긴급]/Breaking 표시가 있거나, 짧은 시간에 여러 매체(3곳+)가 같은 사건(해킹·장애·인수 등)을 보도.
 *   주가·시황 기사는 뺀다.
 * - 결과는 KV(breaking:v1)에 두고 앱(대시보드 맨 위 카드)이 읽는다. 새 사건이면 푸시 알림을 보낸다
 *   (같은 사건이 계속 보도되면 카드만 갱신하고 알림은 다시 보내지 않음).
 */
import { hashArticleId } from './utils/hash.js';

export const BREAKING_KEY = 'breaking:v1';
const KEEP_SECONDS = 3 * 24 * 3600;
const SHOW_MS = 6 * 3600 * 1000; // 마지막으로 조건을 만족한 뒤 6시간 동안 카드 표시
const REWRITE_MS = 3600 * 1000; // 같은 사건이면 lastSeenAt은 1시간에 한 번만 갱신 (카드 표시는 최대 1시간 일찍 끝날 수 있음)
const SCAN_HOURS = 6; // 같은 사건 묶기(매체 수 세기)에 보는 범위
const FRESH_HOURS = 3; // 후보 기사는 최근 3시간 안에 발행·수집된 것
// 같은 사건 기사가 12시간보다 먼저 나와 있으면 이미 알려진 소식이라 속보가 아니다
// (2026-12-08 사용자 지적: 12/5부터 보도된 '삼성 모덱서스 인수설'이 12/7 기사를 늦게 다시 수집하면서 속보로 뜸)
const STALE_HOURS = 12;
const LOAD_HOURS = 24; // 이미 알려진 소식인지 보려고 최근 24시간 수집분을 읽는다
const NOTIFIED_KEEP = 40;
// 속보로 인정하는 보도 매체 수 (2026-12-22 사용자 요청: 3·4·4곳 → 8·9·10곳, [속보]·[긴급] 표시가 있어도 같은 조건)
const INCIDENT_OUTLETS = 8; // 업무 관련 주제 + 사고
const MAJOR_OUTLETS = 9; // 업무 관련 주제 + 인수·제재·소송 등
const UNNAMED_OUTLETS = 10; // 회사 이름 없는 대형 사고(규모 표시 필요)

const MARKER_RE = /[[【(<]\s*(?:속보|긴급|1보|2보)\s*[\]】)>]|^\s*(?:속보|긴급)\s*[:：|]|^\s*breaking(?:\s+news)?\s*[:：|\-–—]|[[【(<]\s*breaking(?:\s+news)?\s*[\]】)>]|突发|快讯/i;

// 업무 관련 키워드 — STRONG은 우리 회사·직접 경쟁사. TOPIC은 분야별 뉴스 4개 분야 범주를 따른다
const STRONG_TERMS = ['삼성', 'samsung', '갤럭시', 'galaxy', 'lg', '스마트싱스', 'smartthings'];
const TOPIC_TERMS = [
  '스마트홈', 'smart home', '홈ai', '홈 ai', '가전', '클라우드', 'cloud', '데이터센터', 'data center', 'datacenter', 'idc',
  '구글', 'google', '애플', 'apple', '아마존', 'amazon', 'aws', '마이크로소프트', 'microsoft', '애저', 'azure',
  '엔비디아', 'nvidia', '오픈ai', 'openai', '메타', '딥시크', 'deepseek', '화웨이', 'huawei', '샤오미', 'xiaomi',
  '알리바바', 'alibaba', '텐센트', 'tencent', '바이두', 'baidu', 'ai', '인공지능',
  '华为', '小米', '阿里', '腾讯', '百度', '智能家居', '数据中心', '云',
  // 분야별 뉴스 4개 분야(스마트홈·홈 허브 / 빅테크·클라우드·AI / 보안 / 업계 동향)에 맞춘 주제어 (2026-12-22 사용자 요청)
  '홈 허브', '홈허브', '구글 홈', '알렉사', 'alexa', '매터', 'iot', '사물인터넷', '스마트기기', '스마트 기기',
  '앤트로픽', 'anthropic', '클로드', 'claude', '제미나이', 'gemini', '챗gpt', 'chatgpt', 'gpt', 'llm', '에이전트', '오라클', 'oracle', '퍼플렉시티', 'perplexity',
  '보안', '취약점', '제로데이', 'zero-day', '양자내성', '양자 내성', 'pqc', '암호화',
  '구조조정', '감원', '실적', 'layoff',
];
// 대형 사고(보안·장애) — 회사 이름이 없어도 여러 매체가 동시에 보도하면 업무 관련으로 본다
const INCIDENT_TERMS = [
  '해킹', '해커', '침해', '유출', '랜섬웨어', '사이버공격', '사이버 공격', '디도스', 'ddos', '장애', '먹통', '마비',
  '접속 중단', '서비스 중단', '생산 중단', '가동 중단', '화재', '정전', '폭발',
  'hack', 'breach', 'outage', 'ransomware', 'cyberattack', 'leak', '黑客', '泄露', '宕机', '故障',
];
const MAJOR_TERMS = [
  '인수', '합병', 'm&a', '압수수색', '사임', '별세', '리콜', '제재', '수출통제', '수출 통제', '관세', '소송', '파업',
  '구조조정', '감원', 'layoff', 'acquire', 'acquisition', 'recall', 'sanction', 'lawsuit', 'strike', 'ban', '收购', '制裁', '召回',
];
// 이미 알려진 사건의 수사·재판 후속 기사 — [속보] 표시가 없으면 긴급 속보로 보지 않는다
// (2026-12-07 사용자 요청: '삼성 자회사 기술유출 가담 혐의 변호사 사임' 기사가 '유출'+'사임'+6개 매체로 속보에 뜸)
const LEGAL_FOLLOWUP_RE = /재판|기소|선고|항소|상고|공판|징역|집행유예|벌금|판결|송치|영장|혐의|피고|변호사|검찰|법원|구속|indicted|sentenced|trial|verdict|court|判决|起诉/i;
// 당국의 주문·점검·예방 당부, 위협 전망 같은 '정책·경고' 기사 — 사고가 실제로 일어난 게 아니므로 [속보] 표시가 없으면 긴급 속보가 아니다
// (2026-12-09 사용자 지적: '해킹 위협 커진 보험 영업망…금감원, GA 보안 관리 고삐'가 해킹+6개 매체로 속보에 뜸)
const POLICY_WARNING_RE = /주문|당부|권고|권유|강화|점검|고삐|우려|위협|대책|가이드라인|지침|예방|대비|캠페인|촉구|요구|당국|감독|감사|경고|주의보|전망|분석|진단|토론|세미나|간담회|비상|사태에|노리는|짚어|살펴|돌아보|해부|들여다/;
// 소문·미확정 단계의 인수·합병 기사 — 확정 기사가 나오면 그때 새 사건으로 잡는다 (2026-12-09: 12/8 '인수설 확정된 사항 없어'가 속보로 가고 12/9 확정 기사가 또 속보로 감)
const RUMOR_RE = /(인수|합병|매각|인수전|추진|검토|철수)설|소문|루머|것으로 알려|알려졌다|전해졌|확정된 사항 없|부인(?:했|하며|하고|한다|설)|rumou?r|reportedly|in talks/i;
// 회사 이름 없는 사고(주제 키워드 없음)가 속보가 되려면 규모가 보여야 한다 — 50만 명·건 이상 또는 억 단위, 생산·서비스 중단
const SCALE_RE = /(?:\d{3,}|[5-9]\d)만\s*(?:명|건|개|곳)|\d+(?:\.\d+)?억\s*(?:명|건)|생산\s*중단|가동\s*중단|서비스\s*중단|접속\s*중단|먹통|마비|대규모|대란|전면 중단|공장.{0,6}멈/;
// 반도체·AI칩 기사는 속보에서 제외 (2026-12-22 뉴스 선택과 같은 규칙, 2026-12-25 사용자 요청). 엔비디아·GPU 같은 회사·제품 이름만으로는 제외하지 않는다
const CHIP_RE = /반도체|파운드리|하이닉스|마이크론|tsmc|micron|semiconductor|foundry|hbm|d\s?ram|낸드|nand|웨이퍼|wafer|ai\s?칩|칩셋|메모리\s?(?:가격|시장|업황|공급|칩)|\bchips?\b|半导体|芯片/i;
const EXCLUDE_RE = /주가|특징주|목표주가|증시|코스피|코스닥|상한가|하한가|시황|급등|급락|장중|etf|환율|stock|shares|股价|涨停|跌停/i;
// 커뮤니티 글은 속보 후보에서 뺀다. 카테고리는 2026-12-08부터 '분야 / 주제' 형식('IT / 커뮤니티'), 옛 이름도 남겨 둔다.
const EXCLUDED_CATEGORIES = new Set(['IT 커뮤니티', 'IT / 커뮤니티']);

const lower = (s) => String(s || '').toLowerCase();
const hasTerm = (text, terms) => terms.some((t) => (/^[a-z&]+$/.test(t) ? new RegExp(`(^|[^a-z])${t.replace('&', '\\&')}([^a-z]|$)`).test(text) : text.includes(t)));

const PARTICLE_RE = /(으로|에서|에게|까지|부터|이|가|은|는|을|를|의|에|도|로|와|과)$/;
const STOP_TOKENS = new Set(['속보', '긴급', '단독', '종합', '1보', '2보', '외신', 'the', 'and', 'for', 'with', 'from', 'breaking', 'news']);
// 흔한 회사·분야 이름과 사건 종류 낱말 — 이것만 겹치면 같은 사건으로 보지 않는다 ('AI 보안' 기사끼리 묶이는 것 방지)
const GENERIC_TOKENS = new Set([
  '삼성', '삼성전자', 'samsung', 'lg', 'lg전자', 'ai', '클라우드', 'cloud', '데이터센터', '구글', 'google', '애플', 'apple',
  '중국', '정부', '국내', '글로벌', '세계', '기업', '업계', '시장', '서비스', '플랫폼', '보안', '해킹', '유출', '침해', '장애',
  '공격', '사고', '피해', '정보', '개인정보', '확인', '발생', '의심', '위협', '강화', '비상', '중단', '대응', '취약점',
  '랜섬웨어', '디도스', '사이버', '미확인', '조사', '당국', '주의보', 'hack', 'breach', 'security', 'outage',
  '정황', '접속', '사실', '여부', '관련', '일부', '전망', '예정', '추진', '발표', '공개', '출시', '계획', '논란', '우려',
  '가능성', '현황', '파악', '일시', '복구', '차단', '인수', '합병', '제재', '미국', '한국', '국가',
]);

/** 제목 → 핵심 낱말 집합 (조사 떼고 2글자 이상) */
export function titleTokens(title) {
  const out = new Set();
  for (const raw of lower(title).replace(/[[【(<][^\]】)>]{1,6}[\]】)>]/g, ' ').match(/[0-9a-z가-힣一-鿿]+/g) || []) {
    let t = raw;
    if (/[가-힣]$/.test(t) && t.length > 2) t = t.replace(PARTICLE_RE, '');
    if (t.length < 2 || STOP_TOKENS.has(t)) continue;
    out.add(t);
  }
  return out;
}

/** 같은 사건인지: 핵심 낱말 2개 이상 겹치고 그중 하나는 흔한 이름·사건 낱말이 아닐 것 (또는 4개 이상 겹침) */
export function sameEvent(a, b) {
  let shared = 0;
  let specific = false;
  for (const t of a) {
    if (!b.has(t)) continue;
    shared += 1;
    if (!GENERIC_TOKENS.has(t)) specific = true;
  }
  return (shared >= 2 && specific) || shared >= 4;
}

// 제목 맨 앞 낱말이 이런 일반어면 '회사 이름'으로 보지 않는다
const NOT_COMPANY = new Set([
  'ai', '클라우드', 'cloud', '데이터센터', '중국', '정부', '국내', '글로벌', '세계', '기업', '업계', '시장', '서비스', '플랫폼', '보안', '해킹',
  '유출', '침해', '장애', '공격', '사고', '피해', '정보', '개인정보', '미국', '한국', '국가', '대규모', '사이버', '랜섬웨어', '해커', '외부',
]);

/**
 * 같은 회사의 사고인지: 두 제목의 맨 앞 낱말(회사 이름)이 같고 둘 다 사고 기사.
 * 매체마다 표현이 달라 sameEvent가 놓치는 경우 (2026-12-10: 삼성화재 외부접근 사건이 09:30·18:00 두 번 알림).
 */
export function sameCompanyIncident(a, b) {
  const first = a?.[0];
  if (!first || first !== b?.[0] || NOT_COMPANY.has(first)) return false;
  return hasTerm(a.join(' '), INCIDENT_TERMS) && hasTerm(b.join(' '), INCIDENT_TERMS);
}
const COMPANY_REPEAT_MS = 24 * 3600 * 1000;

/** 기사 한 건이 속보 후보인지와 점수 */
export function classify(title) {
  const text = lower(title);
  if (EXCLUDE_RE.test(text) || CHIP_RE.test(text)) return null;
  const marker = MARKER_RE.test(title);
  if (LEGAL_FOLLOWUP_RE.test(text)) return null;
  if (POLICY_WARNING_RE.test(text)) return null;
  if (RUMOR_RE.test(text)) return null;
  const strong = hasTerm(text, STRONG_TERMS);
  const topic = strong || hasTerm(text, TOPIC_TERMS);
  const incident = hasTerm(text, INCIDENT_TERMS);
  const major = hasTerm(text, MAJOR_TERMS);
  if (!topic && !incident) return null;
  if (!marker && !incident && !major) return null;
  return { marker, strong, topic, incident, major };
}

function isEventTitle(title) {
  const text = lower(title);
  return MARKER_RE.test(title) || hasTerm(text, INCIDENT_TERMS) || hasTerm(text, MAJOR_TERMS);
}

// 대표 기사(메시지로 복사할 1건) — 신뢰할 만한 매체 + 내용이 충실한 기사 (2026-12-10 사용자 요청)
// 3 = 통신사·종합일간지·방송·주요 경제지, 2 = IT·보안 전문지·경제지, 그 밖 0
const OUTLET_TIERS = [
  [3, ['연합뉴스', '뉴시스', '뉴스1', '조선일보', '중앙일보', '동아일보', '한겨레', '경향신문', '한국일보', 'kbs', 'mbc', 'sbs', 'ytn', 'jtbc',
    '매일경제', '한국경제', '조선비즈', 'reuters', 'associated press', 'ap news', 'bbc', 'cnbc', 'the verge', 'techcrunch']],
  [2, ['전자신문', '디지털데일리', '지디넷', 'zdnet', '아이뉴스24', '블로터', '보안뉴스', '데일리시큐', '디지털타임스', '서울경제', '머니투데이',
    '이데일리', '헤럴드경제', '아시아경제', '파이낸셜뉴스', '서울신문', '국민일보', '세계일보', 'wired', '9to5mac', 'the hacker news', 'dark reading', 'bloomberg', 'wsj']],
];
export function outletTier(source) {
  const s = lower(source);
  return OUTLET_TIERS.find(([, names]) => names.some((n) => s.includes(n)))?.[0] || 0;
}

/** 대표 기사 점수: 매체 신뢰도(최대 6) + 내용 충실도(요약 길이 최대 3, 숫자 0.5, 원문 링크 0.5) − 한 줄 속보(1) */
function representativeScore(a) {
  const title = String(a.title || '');
  return (
    outletTier(a.source) * 2 +
    (Math.min(String(a.summary || '').trim().length, 200) / 200) * 3 +
    (/\d/.test(title) ? 0.5 : 0) +
    (/^https?:\/\/news\.google\.com\//.test(a.link || '') ? 0 : 0.5) -
    (MARKER_RE.test(title) ? 1 : 0)
  );
}

/** 같은 사건 기사들 중 대표 1건 (동점이면 앞에 있는 것) */
export function pickRepresentative(articles) {
  let best = null;
  for (const a of articles || []) {
    if (!a?.title || !a?.link) continue;
    const score = representativeScore(a);
    if (!best || score > best.score) best = { a, score };
  }
  return best && { articleId: best.a.articleId || null, title: best.a.title, link: best.a.link, source: best.a.source || '' };
}

/** 기사 시각 = 발행 시각과 수집 시각 중 이른 쪽 (구글 뉴스는 며칠 지난 기사를 늦게 주기도 함). 미래 발행 시각은 무시 */
export function articleTimeMs(a, now = Date.now()) {
  const seen = a?.firstSeenMs || 0;
  const pub = Date.parse(a?.pubDate || '');
  if (Number.isFinite(pub) && pub > 0 && pub <= now + 3600 * 1000) return seen ? Math.min(seen, pub) : pub;
  return seen;
}

/**
 * 기사 목록에서 지금 보여 줄 속보 1건을 고른다 (순수 함수 — 테스트용).
 * @param {{articleId, title, link, source, category, pubDate, firstSeenMs}[]} articles
 */
export function pickBreaking(articles, { now = Date.now() } = {}) {
  const fresh = now - FRESH_HOURS * 3600 * 1000;
  const scanFrom = now - SCAN_HOURS * 3600 * 1000;
  const staleBefore = now - STALE_HOURS * 3600 * 1000;
  const pool = articles
    .filter((a) => a?.title && a?.link && !EXCLUDED_CATEGORIES.has(a.category))
    .map((a) => ({ ...a, at: articleTimeMs(a, now) }));

  let best = null;
  for (const a of pool) {
    if (a.at < fresh) continue;
    const c = classify(a.title);
    if (!c) continue;
    a.tokens ||= titleTokens(a.title);
    // 같은 사건 기사 — 묶음 안 기사도 사건 기사(해킹·장애·인수 등 또는 속보 표시)여야 한다
    const same = pool.filter((b) => b === a || (sameEvent(a.tokens, (b.tokens ||= titleTokens(b.title))) && isEventTitle(b.title)));
    // 12시간보다 먼저 나온 같은 사건 기사가 있으면 이미 알려진 소식 ([속보] 표시가 있어도 같다 — 2026-12-22 사용자 요청)
    if (same.some((b) => b.at < staleBefore)) continue;
    // 매체 수는 최근 6시간 안에 나온 기사만 센다
    const cluster = same.filter((b) => b.at >= scanFrom);
    const outlets = new Set(cluster.map((b) => lower(b.source).trim() || b.link)).size;
    const anyMarker = c.marker || cluster.some((b) => MARKER_RE.test(b.title));
    // 업무 관련 + ([속보]/[긴급] 표시 or 사고를 3곳+·인수/제재 등을 4곳+가 보도), 또는 회사 이름 없어도 대형 사고를 4곳+가 보도
    const scaled = cluster.some((b) => SCALE_RE.test(b.title));
    const qualifies =
      (c.topic && ((c.incident && outlets >= INCIDENT_OUTLETS) || (c.major && outlets >= MAJOR_OUTLETS))) || (c.incident && outlets >= UNNAMED_OUTLETS && scaled);
    if (!qualifies) continue;
    const score =
      (anyMarker ? 4 : 0) + Math.min(outlets, 5) + (c.strong ? 3 : 0) + (c.incident ? 2 : 0) + (c.major ? 1 : 0) + (c.marker ? 1 : 0) +
      // 같은 점수면 더 최근 기사
      (a.at - fresh) / (FRESH_HOURS * 3600 * 1000);
    if (!best || score > best.score) best = { article: a, cluster, outlets, score };
  }
  if (!best) return null;

  const { article, cluster, outlets, score } = best;
  const related = cluster
    .filter((b) => b !== article)
    .sort((x, y) => y.at - x.at)
    .filter((b, i, arr) => arr.findIndex((o) => lower(o.source) === lower(b.source)) === i)
    .slice(0, 4)
    .map((b) => ({ title: b.title, link: b.link, source: b.source || '' }));
  return {
    articleId: article.articleId,
    title: article.title,
    link: article.link,
    source: article.source || '',
    category: article.category || '',
    publishedAt: article.pubDate || '',
    outlets,
    score: Math.round(score * 10) / 10,
    related,
    representative: pickRepresentative([article, ...cluster.filter((b) => b !== article)]),
    tokens: [...article.tokens],
  };
}

function kstLabel(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** 앱에 보여 줄 현재 속보 (없거나 지났으면 null) */
export async function getBreaking(env, { now = Date.now() } = {}) {
  const state = env.RSS_CACHE ? await env.RSS_CACHE.get(BREAKING_KEY, 'json') : null;
  const cur = state?.current;
  if (!cur || now - (cur.lastSeenAt || cur.detectedAt) > SHOW_MS) return null;
  const { tokens, ...rest } = cur;
  // 대표 기사 기능 전에 저장된 속보는 카드에 있는 기사들 중에서 고른다
  rest.representative ||= pickRepresentative([rest, ...(rest.related || [])]);
  return rest;
}

/** D1에서 최근 수집 기사 읽기 */
async function loadRecentArticles(db) {
  const { results } = await db
    .prepare(
      `SELECT article_id, title, COALESCE(original_link, link) AS link, source, summary, category, pub_date, first_seen_at
         FROM archived_articles
        WHERE first_seen_at >= datetime('now', ?)
        ORDER BY first_seen_at DESC
        LIMIT 1500`
    )
    .bind(`-${LOAD_HOURS} hours`)
    .all();
  return (results || []).map((r) => ({
    articleId: r.article_id,
    title: r.title,
    link: r.link,
    source: r.source,
    summary: r.summary,
    category: r.category,
    pubDate: r.pub_date,
    firstSeenMs: Date.parse(String(r.first_seen_at).replace(' ', 'T') + 'Z') || 0,
  }));
}

/**
 * 감지 → KV 저장 → 새 사건이면 알림.
 * @param {object} opts.extraArticles - 수집하지 않는 시각에 따로 받은 속보 검색 결과
 * @param {(payload) => Promise<object>} opts.notify - 푸시 알림 보내기 (webPush.js의 sendPushToAll)
 */
export async function detectBreaking(env, { now = Date.now(), extraArticles = [], notify } = {}) {
  if (!env.DB || !env.RSS_CACHE) return { skipped: 'NOT_CONFIGURED' };
  const articles = [...(await loadRecentArticles(env.DB)), ...extraArticles];
  const found = pickBreaking(articles, { now });
  const state = (await env.RSS_CACHE.get(BREAKING_KEY, 'json')) || { current: null, notified: [] };
  state.notified = Array.isArray(state.notified) ? state.notified : [];
  if (!found) return { found: false, scanned: articles.length };

  const tokens = new Set(found.tokens);
  const cur = state.current;
  const sameAsCurrent =
    cur && now - (cur.lastSeenAt || cur.detectedAt) <= SHOW_MS && (cur.articleId === found.articleId ||
      sameEvent(tokens, new Set(cur.tokens || [])) ||
      sameCompanyIncident(found.tokens, cur.tokens));
  const alreadyNotified = state.notified.some(
    (n) =>
      n.articleId === found.articleId ||
      sameEvent(tokens, new Set(n.tokens || [])) ||
      (now - n.at < COMPANY_REPEAT_MS && sameCompanyIncident(found.tokens, n.tokens))
  );

  if (sameAsCurrent) {
    // 같은 사건이 계속 보도됨 → 카드만 갱신 (매체 수가 늘었으면 그 기사로), 알림은 다시 안 보냄.
    // 바뀐 게 없고 마지막 갱신이 1시간 안이면 KV에 다시 쓰지 않는다 (하루 쓰기 1,000번 한도, 2026-12-08)
    const better = found.outlets > (cur.outlets || 0);
    if (!better && now - (cur.lastSeenAt || cur.detectedAt) < REWRITE_MS) {
      return { found: true, updated: false, title: cur.title, outlets: cur.outlets };
    }
    state.current = { ...cur, ...(found.outlets >= (cur.outlets || 0) ? found : {}), detectedAt: cur.detectedAt, lastSeenAt: now };
    await env.RSS_CACHE.put(BREAKING_KEY, JSON.stringify(state), { expirationTtl: KEEP_SECONDS });
    return { found: true, updated: true, title: state.current.title, outlets: state.current.outlets };
  }
  if (alreadyNotified) return { found: true, skipped: 'ALREADY_NOTIFIED', title: found.title };

  state.current = { ...found, detectedAt: now, lastSeenAt: now, detectedLabel: kstLabel(now) };
  state.notified = [{ articleId: found.articleId, tokens: found.tokens, at: now }, ...state.notified].slice(0, NOTIFIED_KEEP);
  await env.RSS_CACHE.put(BREAKING_KEY, JSON.stringify(state), { expirationTtl: KEEP_SECONDS });

  let pushed = null;
  if (notify) {
    try {
      pushed = await notify({
        title: '🚨 JD Times 긴급 속보',
        body: `${found.title}${found.source ? ` — ${found.source}` : ''}${found.outlets > 1 ? ` (${found.outlets}개 매체)` : ''}`,
        url: '/?breaking=1',
        tag: `breaking-${found.articleId}`,
      });
    } catch (err) {
      pushed = { error: String(err?.message || err) };
    }
  }
  return { found: true, isNew: true, title: found.title, outlets: found.outlets, score: found.score, pushed };
}

/** 수집하지 않는 시각용 속보 검색어 (구글 뉴스, 최근 1시간) */
export const BREAKING_SEARCH_QUERY =
  'when:1h (속보 OR 긴급) (삼성 OR LG OR 해킹 OR 유출 OR 랜섬웨어 OR 장애 OR 먹통 OR 클라우드 OR 데이터센터 OR 스마트홈 OR 구글 OR 애플 OR 엔비디아 OR 오픈AI OR 딥시크 OR 화웨이 OR 샤오미)';

/** parseRssItems 결과 → detectBreaking의 extraArticles 형식 */
export async function toExtraArticles(items, now = Date.now()) {
  const out = [];
  for (const it of items || []) {
    if (!it?.title || !it?.link) continue;
    out.push({
      articleId: it.id || (await hashArticleId(it.link)),
      title: it.title,
      link: it.link,
      source: it.source || '',
      category: '속보 검색',
      pubDate: it.pubDate || '',
      firstSeenMs: now,
    });
  }
  return out;
}
