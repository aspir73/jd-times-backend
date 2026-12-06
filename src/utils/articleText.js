/**
 * 수집 기사의 '기사가 아닌 항목'과 요약 머리말을 거르는 규칙 (2026-12-07 시트 요약 점검 후).
 *
 * 1) 구글 뉴스가 기사가 아닌 페이지를 기사처럼 올리는 경우가 있다 — 링크 변환이 틀린 게 아니라 항목 자체가 잘못됨:
 *    - AI Business(site: 검색 피드): 사이트의 봇 차단 스크립트(/cdn-cgi/challenge-platform/…)가 색인돼
 *      제목이 '- AI Business' / '- aibusiness.com'뿐인 항목만 들어왔다(7일 77건, 진짜 기사 0건).
 *    - 전자신문: 사진 팝업 페이지(/tools/image_popup.html)가 사진 설명을 제목으로 해서 들어왔다.
 * 2) 기사 페이지 설명 문구(og:description)는 '[서울=뉴시스] 홍길동 기자 = …' 같은 머리말로 시작하거나,
 *    뉴스레터 인사말·팟캐스트 소개처럼 기사 내용이 아닌 경우가 있다.
 */

const norm = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** 제목이 언론사 이름·도메인뿐인 항목 (예: '- AI Business', '- aibusiness.com') */
export function isJunkTitle(title, source) {
  const t = String(title || '').replace(/^[\s\-–—|:]+/, '').trim();
  if (!t) return true;
  if (source && norm(t) === norm(source)) return true;
  return /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(t);
}

/** 기사 원문일 수 없는 주소 (봇 차단 스크립트, 사진 팝업, 정적 파일) */
export function isJunkArticleUrl(url) {
  if (!url) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const path = u.pathname.toLowerCase();
  if (path.includes('/cdn-cgi/')) return true;
  if (/image_?popup|photo_?popup|imgpopup/.test(path)) return true;
  return /\.(js|css|png|jpe?g|gif|webp|svg|ico|woff2?)$/.test(path);
}

// 요약 앞 머리말: [서울=뉴시스] / [사진=미국 국가안보국(NSA)] / (서울=연합뉴스) / 【서울=뉴시스】
const DATELINE_SQUARE = /^\s*\[[^\]]{0,40}=[^\]]{0,40}\]\s*/;
const DATELINE_PAREN = /^\s*\([^)]{1,25}=[^)]{0,15}\)\s*/;
const DATELINE_LENTICULAR = /^\s*[【〔][^】〕]{1,40}[】〕]\s*/;
// 기자 이름: '홍길동 기자 =', '홍길동·김철수 기자 =', '권지원 박선정 기자 =', '홍길동 특파원 ='
const REPORTER_EQ = /^\s*[가-힣]{2,4}(?:[\s·ㆍ,]+[가-힣]{2,4})*\s*(?:선임|수석|객원|인턴|대표)?\s*(?:기자|특파원)\s*=\s*/;
// 괄호 속 기자 표기: '[아이뉴스24 홍길동 기자]', '(홍길동 기자)'
const REPORTER_BRACKET = /^\s*[[(【]\s*[^\])】]{0,25}(?:기자|특파원)[^\])】]{0,40}[\])】]\s*/;
// 기자 이름 + 이메일: '홍길동 기자 hong@example.com'
const REPORTER_EMAIL = /^\s*[가-힣]{2,4}\s*(?:기자|특파원)\s*[\w.+-]+@[\w.-]+\s*/;
// 영문 기자 이름 여럿이 한국어 본문 앞에 붙은 경우: 'Phoebe SeersㆍLawrence White논의 내용을…'
// (이름 하나만으로는 떼지 않는다 — 'Inc Ransom이라는 랜섬웨어 단체가…' 같은 본문을 지우게 됨)
const LATIN_BYLINE = /^\s*[A-Z][a-z]+ [A-Z][a-z]+(?:\s*[ㆍ·]\s*[A-Z][a-z]+ [A-Z][a-z]+)+\s*(?=[가-힣])/;

// 기사 내용이 아닌 설명 문구 → 빈칸
const NOT_ARTICLE = [
  /^.{0,40}(독자|구독자|회원) 여러분/,
  /^\s*listen to (a|the) recap/i,
  /^\s*(subscribe|sign up) (to|for) /i,
  /^\s*소식통 링크\s*:/, // 로이터 한국어판 면책 문구('소식통 링크: … 로이터는 이 기사의 내용을 확인하지 않았으며')
  /^.{0,80}로이터는 이 기사의 내용을 확인하지 않았/,
];

/** 요약(기사 첫 문장)에서 날짜선·기자 머리말을 떼고, 기사 내용이 아닌 문구는 빈 값으로 */
export function cleanLeadSummary(summary) {
  let s = String(summary || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s
      .replace(DATELINE_SQUARE, '')
      .replace(DATELINE_PAREN, '')
      .replace(DATELINE_LENTICULAR, '')
      .replace(REPORTER_EQ, '')
      .replace(REPORTER_BRACKET, '')
      .replace(REPORTER_EMAIL, '')
      .replace(LATIN_BYLINE, '')
      .replace(/^[\s=\-–—:·]+/, '')
      .trim();
    if (s === before) break;
  }
  if (NOT_ARTICLE.some((re) => re.test(s))) return '';
  return s.length < 20 ? '' : s;
}
