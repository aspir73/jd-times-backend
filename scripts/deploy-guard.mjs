/**
 * 배포 전 안전장치 — wrangler.toml의 [build] command로 연결돼 있어서
 * `npx wrangler deploy`(와 `wrangler dev`)를 실행할 때마다 먼저 돈다.
 *
 * 막는 상황: 다른 PC/세션에서 GitHub 최신 코드(origin/main)를 받지 않은 채 배포해서
 *            그동안의 변경이 운영에서 통째로 사라지는 것 (2026-12-01 장애 원인).
 *
 * - origin/main에 있는 커밋이 지금 코드(HEAD)에 없으면 → 중단 (git pull 안내)
 * - 커밋 안 된 src 변경이 있으면 → 경고만 (배포는 진행)
 * - 네트워크가 안 돼서 fetch 실패 → 경고만
 * 급할 때 우회: SKIP_DEPLOY_GUARD=1 npx wrangler deploy
 */
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const warn = (msg) => console.warn(`\x1b[33m[deploy-guard] ${msg}\x1b[0m`);

if (process.env.SKIP_DEPLOY_GUARD === '1') {
  warn('SKIP_DEPLOY_GUARD=1 — 확인을 건너뜁니다.');
  process.exit(0);
}

try {
  git('rev-parse', '--git-dir');
} catch {
  warn('git 저장소가 아니라 확인을 건너뜁니다.');
  process.exit(0);
}

try {
  execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { stdio: 'ignore', timeout: 15000 });
} catch {
  warn('origin/main을 가져오지 못했습니다(오프라인?). 최신 코드인지 확인하지 못한 채 진행합니다.');
}

let behind = 0;
try {
  behind = Number(git('rev-list', '--count', 'HEAD..origin/main'));
} catch {
  warn('origin/main과 비교하지 못했습니다. 진행합니다.');
}

if (behind > 0) {
  const missing = git('log', '--oneline', '-5', 'HEAD..origin/main');
  console.error(
    `\x1b[31m[deploy-guard] 중단: 이 코드에는 GitHub(origin/main)의 커밋 ${behind}개가 빠져 있습니다.\n` +
      `이대로 배포하면 그 변경이 운영 서버에서 사라집니다.\n\n${missing}\n\n` +
      `해결: git pull origin main  →  npm test  →  다시 배포\x1b[0m`
  );
  process.exit(1);
}

const dirty = git('status', '--porcelain', '--untracked-files=no', '--', 'src', 'wrangler.toml');
if (dirty) warn(`커밋 안 된 변경이 포함돼 배포됩니다 — 배포 후 꼭 커밋·푸시하세요:\n${dirty}`);
