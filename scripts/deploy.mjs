/**
 * npm run deploy — 테스트 → 배포(배포 전 안전장치 포함) → 배포 후 상태 확인.
 *
 * 배포 후 확인: 세션 없이 /api/auth/me를 부르면 정상 서버는 401(LOGIN_REQUIRED/UNAUTHORIZED)을 준다.
 * 다른 응답(예: 모든 요청 404)이면 운영이 깨진 것이니 바로 알리고 되돌리는 방법을 안내한다.
 */
import { execSync } from 'node:child_process';

const HEALTH_URL = process.env.HEALTH_URL || 'https://jd-times-backend.jaedong-jung.workers.dev/api/auth/me';
const run = (cmd) => execSync(cmd, { stdio: 'inherit' });

run('npm test');
run('npx wrangler deploy');

let status;
let body = '';
for (let attempt = 1; attempt <= 3; attempt++) {
  try {
    const res = await fetch(HEALTH_URL);
    status = res.status;
    body = await res.text();
    if (status === 401) break;
  } catch (err) {
    body = String(err);
  }
  await new Promise((r) => setTimeout(r, 3000));
}

if (status === 401 && /LOGIN_REQUIRED|UNAUTHORIZED/.test(body)) {
  console.log(`\x1b[32m[deploy] 배포 후 확인 OK — ${HEALTH_URL} → 401 ${body.slice(0, 60)}\x1b[0m`);
} else {
  console.error(
    `\x1b[31m[deploy] 배포 후 확인 실패 — ${HEALTH_URL} → ${status ?? '응답 없음'} ${body.slice(0, 120)}\n` +
      `운영 서버가 정상이 아닐 수 있습니다. 바로 되돌리려면: npx wrangler rollback\x1b[0m`
  );
  process.exit(1);
}
