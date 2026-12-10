/**
 * 피드 운영 리포트 — `npm run feed:health`
 *
 * 피드가 계속 늘어나면서(2026-12 기준 76개) 겹치는 피드·죽은 피드가 쌓이는 문제를 위해 만든 점검 도구.
 * feeds 테이블 + archived_articles(feed_id)를 합쳐서 피드별 최근 수집 현황을 보여준다.
 *
 * 주의: "이 피드 기사가 실제로 Today 대시보드/CEO 보고에 선정됐는지"는 여기 없다 —
 *       선정 결과는 구글 시트에만 있고 기사ID만 적혀 있어서 feed_id로 못 바로 이어 붙인다.
 *       필요하면 시트의 기사ID 목록을 받아서 archived_articles와 조인하는 2단계 스크립트로 확장할 것.
 */
import { execSync } from 'node:child_process';

const run = (sql) => {
  // 셸을 거쳐 실행해야 Windows에서도 npx를 찾는다(직접 실행하면 ENOENT). SQL은 한 줄로 만들고 큰따옴표로 감싼다(SQL 안에는 작은따옴표만 쓴다).
  const raw = execSync(`npx wrangler d1 execute jd-times-db --remote --json --command "${sql.replace(/\s+/g, ' ').trim()}"`, {
    encoding: 'utf8',
    maxBuffer: 1024 * 1024 * 32,
  });
  const jsonStart = raw.indexOf('[');
  const data = JSON.parse(raw.slice(jsonStart));
  return data[0].results;
};

const rows = run(`
  SELECT f.id, f.title, f.category, f.type, f.last_fetch_ok, f.last_fetch_error, f.last_item_count,
    (SELECT COUNT(*) FROM archived_articles a WHERE a.feed_id = f.id AND a.first_seen_at >= datetime('now','-7 days')) AS articles_7d,
    (SELECT COUNT(*) FROM archived_articles a WHERE a.feed_id = f.id AND a.first_seen_at >= datetime('now','-30 days')) AS articles_30d
  FROM feeds f
  ORDER BY f.category, f.id
`);

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const YELLOW = '\x1b[33m';
const DIM = '\x1b[2m';

let curCategory = null;
let zeroCount = 0;
let failCount = 0;

console.log(`총 ${rows.length}개 피드\n`);

for (const r of rows) {
  if (r.category !== curCategory) {
    curCategory = r.category;
    console.log(`\n${DIM}── ${curCategory || '(분류 없음)'} ──${RESET}`);
  }
  const flags = [];
  if (!r.last_fetch_ok) {
    flags.push(`${RED}FETCH-FAIL${RESET}`);
    failCount++;
  }
  if ((r.articles_7d ?? 0) === 0) {
    flags.push(`${YELLOW}7일간 0건${RESET}`);
    zeroCount++;
  }
  const flagStr = flags.length ? '  ' + flags.join(' ') : '';
  console.log(
    `  [${r.id}] ${r.title}  ${DIM}(${r.type})${RESET}  7d=${r.articles_7d} 30d=${r.articles_30d}${flagStr}`
  );
  if (!r.last_fetch_ok && r.last_fetch_error) {
    console.log(`       ${DIM}error: ${String(r.last_fetch_error).slice(0, 100)}${RESET}`);
  }
}

console.log(`\n요약: 전체 ${rows.length}개 중 FETCH-FAIL ${failCount}개, 최근 7일간 0건 ${zeroCount}개.`);
if (zeroCount > 0) {
  console.log('7일간 0건인 피드는 쿼리가 너무 좁거나 다른 피드와 겹쳐서 밀린 것일 수 있다 — 삭제/통합을 검토할 것.');
}
