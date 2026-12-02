/**
 * 배포 전 안전장치 — wrangler.toml의 [build] command로 연결돼 있어서
 * `npx wrangler deploy`(와 `wrangler dev`)를 실행할 때마다 먼저 돈다.
 *
 * 막는 상황: 다른 PC/세션에서 GitHub 최신 코드(origin/main)를 받지 않은 채 배포해서
 *            그동안의 변경이 운영에서 통째로 사라지는 것.
 *            (2026-12-01 PC 장애, 2026-12-02 클라우드 세션이 예전 브랜치에서 배포해 CEO Report가 404가 된 장애)
 *
 * 원칙: "GitHub main에 올라간 바로 그 코드"만 배포한다. 확인할 수 없으면 막는다(fail closed).
 * - origin/main을 가져오지 못하거나 비교하지 못하면 → 중단
 * - origin/main에 있는 커밋이 지금 코드(HEAD)에 없으면 → 중단 (git pull 안내)
 * - 지금 코드(HEAD)에 origin/main에 없는 커밋이 있으면 → 중단 (먼저 main에 push / 브랜치면 main에 병합)
 * - 커밋 안 된 src 변경이 있으면 → 경고만 (배포는 진행)
 * 급할 때 우회(사용자가 명시적으로 요청한 경우만): SKIP_DEPLOY_GUARD=1 npx wrangler deploy
 */
import { execFileSync } from 'node:child_process';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const warn = (msg) => console.warn(`\x1b[33m[deploy-guard] ${msg}\x1b[0m`);
const stop = (msg) => {
  console.error(`\x1b[31m[deploy-guard] 중단: ${msg}\n(오프라인에서 wrangler dev만 할 때 등 꼭 필요하면 SKIP_DEPLOY_GUARD=1)\x1b[0m`);
  process.exit(1);
};

if (process.env.SKIP_DEPLOY_GUARD === '1') {
  warn('SKIP_DEPLOY_GUARD=1 — 확인을 건너뜁니다.');
  process.exit(0);
}

try {
  git('rev-parse', '--git-dir');
} catch {
  stop('git 저장소가 아니어서 이 코드가 GitHub main과 같은지 확인할 수 없습니다.');
}

try {
  // refspec을 명시해 origin/main 추적 브랜치를 확실히 갱신한다 (클라우드 세션의 단일 브랜치 clone 대비)
  execFileSync('git', ['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], {
    stdio: 'ignore',
    timeout: 30000,
  });
} catch {
  stop('GitHub에서 origin/main을 가져오지 못해 최신 코드인지 확인할 수 없습니다.');
}

let behind;
let ahead;
try {
  behind = Number(git('rev-list', '--count', 'HEAD..origin/main'));
  ahead = Number(git('rev-list', '--count', 'origin/main..HEAD'));
} catch {
  stop('지금 코드와 origin/main을 비교하지 못했습니다.');
}

if (behind > 0) {
  const missing = git('log', '--oneline', '-5', 'HEAD..origin/main');
  stop(
    `이 코드에는 GitHub(origin/main)의 커밋 ${behind}개가 빠져 있습니다.\n` +
      `이대로 배포하면 그 변경이 운영 서버에서 사라집니다.\n\n${missing}\n\n` +
      `해결: git pull origin main (브랜치라면 main에 병합)  →  npm test  →  다시 배포`
  );
}

if (ahead > 0) {
  const extra = git('log', '--oneline', '-5', 'origin/main..HEAD');
  stop(
    `이 코드에는 GitHub main에 없는 커밋 ${ahead}개가 있습니다. main에 올라가지 않은 코드를 배포하면\n` +
      `다음 main 배포 때 되돌아갑니다.\n\n${extra}\n\n` +
      `해결: main 브랜치에서 git push origin main 후 다시 배포 (브랜치라면 먼저 main에 병합)`
  );
}

const dirty = git('status', '--porcelain', '--untracked-files=no', '--', 'src', 'wrangler.toml');
if (dirty) warn(`커밋 안 된 변경이 포함돼 배포됩니다 — 배포 후 꼭 커밋·푸시하세요:\n${dirty}`);
