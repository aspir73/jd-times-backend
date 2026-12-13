# JD Times 백엔드 — 작업 방침

Cloudflare Worker + D1 + KV. 프론트엔드는 별도 저장소 `aspir73/jd-times-frontend`(Next.js, Vercel)다.
주소(2026-12-08~): 앱 `https://news.lifedeck.dev`(Vercel), 서버 `https://news-api.lifedeck.dev`(Worker 사용자 지정 도메인, `wrangler.toml` routes). 옛 주소 `jd-times-backend.jaedong-jung.workers.dev`도 계속 동작한다.
이 저장소는 PUBLIC이다 — 비밀값, 개인 이메일, 내부 IP 같은 정보는 코드·커밋·이 파일에 절대 쓰지 않는다.

## 세션 인계 (PC ↔ 클라우드)
- 세션을 시작하면 **`docs/HANDOFF.md`부터 읽는다** — 현재 상태, 최근 결정과 이유, 다음에 확인할 일, 사용자 답을 기다리는 질문이 있다.
- 의미 있는 작업을 마치면 `docs/HANDOFF.md`를 갱신해 같이 커밋한다(변경 기록 한 줄 + 끝낸 확인 항목 체크 + 새로 생긴 할 일/질문). 프론트엔드만 바꾼 작업도 여기에 적는다.

## 배포 (확인 없이 자동으로)
- 변경이 끝나고 테스트가 통과하면 사용자에게 묻지 않고 프로덕션까지 배포한다. 순서: 백엔드 먼저, 그다음 프론트엔드.
- 백엔드 배포 절차:
  1. `git fetch origin main` 후 origin/main을 병합한다 (뒤처진 코드로 배포하면 다른 PC·세션의 최신 기능이 프로덕션에서 사라진다 — 2026-12-01에 이 때문에 모든 API가 404가 된 장애가 있었다).
  2. 변경을 main에 올린다 (`git push origin main`). **origin/main에 없는 코드는 배포하지 않는다** — 브랜치에서 배포하면 다음 main 배포 때 되돌아간다.
  3. `npm run deploy` — 테스트 → `wrangler deploy` → `/api/auth/me`가 401 LOGIN_REQUIRED인지 확인까지 한 번에 한다. 실패하면 `npx wrangler rollback`을 제안한다.
  - `wrangler deploy`는 `scripts/deploy-guard.mjs`를 먼저 실행해 HEAD가 origin/main보다 뒤처져 있으면 배포를 막는다. 이 가드를 끄지 않는다 (`SKIP_DEPLOY_GUARD=1`은 사용자가 명시적으로 요청할 때만).
- 배포 후 커밋 SHA와 확인 결과를 보고한다.
- 다음은 반드시 먼저 사용자에게 확인한다: D1 마이그레이션·데이터 삭제 같은 DB 변경, 비밀값(`wrangler secret`) 변경, force push.

## 클라우드 세션(모바일 앱 / claude.ai/code)에서 작업할 때
- `wrangler`는 환경 변수 `CLOUDFLARE_API_TOKEN`(+ `CLOUDFLARE_ACCOUNT_ID`)으로 인증한다. 없으면 배포하지 말고 코드 수정·테스트·push까지만 한 뒤 "PC에서 배포 필요"라고 알린다.
- NAS(구글 뉴스 링크 변환 중계 서버, `nas-decode-server/`)는 집 내부망이라 클라우드에서 접근할 수 없다. NAS 작업은 PC 세션에서 한다.
- 이 파일 밖의 PC 전용 메모(장애 기록 등)는 클라우드 세션에 없다. 오래 유지할 규칙은 이 파일에 추가한다.

## 알아둘 제약
- Workers 무료 플랜: 계정당 Cron 5개, 요청당 서브리퀘스트 50개, CPU 10ms. JD Times는 Cron **1개**(`*/30 * * * *`)만 쓴다(2026-12-07 통합, 나머지 계정 사용: jd-golf-hub-backend 1개). 새 정기 작업은 Cron을 추가하지 말고 `src/cronPlan.js`의 `planCronRun`(실행 시각 KST로 할 일 결정)에 넣는다. 한 실행에 수집과 변환을 함께 넣으면 서브리퀘스트 50개를 나눠 쓰게 되니 주의.
- 무료 한도: **KV 쓰기 하루 1,000번(계정 전체, 골프 앱 포함 — 2026-12-07에 930번까지 참)**, D1 쓰기 하루 10만 행. 매 수집·매 요청마다 KV를 쓰거나, 바뀌지 않은 행을 D1에 다시 쓰는 코드를 넣지 않는다(2026-12-08 정리: 아카이브는 바뀐 기사만 쓰기, RSS KV 캐시는 하루 4번, 속보·대시보드 캐시 쓰기 줄임). 사용량 확인: `npx wrangler d1 info jd-times-db`, KV는 대시보드 또는 GraphQL `kvOperationsAdaptiveGroups`.
- **무료 한도 점검은 코드를 쓸 때와 확인할 때 모두 필수** (2026-12-13: 화면 하나의 `COUNT(*)`가 30초마다 돌아 D1 읽기 하루 500만 행을 넘기고 앱 전체가 잠겼다):
  - 새 D1 쿼리는 "한 번에 읽는 행 × 하루 실행 횟수"를 계산해 보고 넣는다. 읽는 행은 결과 행이 아니라 훑는 행이다. 큰 테이블(`archived_articles`, 수만 행)의 전체 스캔·전체 `COUNT`·인덱스 없는 조건은 화면 갱신·요청·Cron처럼 반복되는 경로에 넣지 않는다.
  - 화면 자동 갱신은 보일 때만, 1분 이상 간격, 서버 캐시를 둔다. 자동 갱신 화면은 "하루 종일 켜 둔 경우"로 계산한다.
  - 확인·진단용 `wrangler d1 execute`도 한도를 쓴다 — 큰 테이블은 인덱스 범위·`LIMIT`로만 조회하고 같은 조회를 반복하지 않는다.
  - KV 쓰기(하루 1,000번), D1 쓰기(10만 행), 요청당 외부 요청 50개·CPU 10ms도 같이 따진다.
  - 배포 후에는 `npx wrangler d1 insights jd-times-db --sort-type=sum --sort-by=reads`로 새 쿼리가 읽기를 늘리지 않았는지 확인한다.
- Cron 문자열은 `wrangler.toml`과 `src/cronPlan.js`(`CRON`)에서 정확히 같아야 한다(테스트가 확인).
- 매일 06:30 KST(21:30 UTC)에 수집 → 구글 시트 내보내기(`src/dailyExport.js`, Apps Script는 `apps-script/JDTimesExport.gs`). Apps Script를 고치면 사용자가 직접 "새 버전으로 배포"해야 반영된다. (07:00 KST 대시보드 회차보다 30분 먼저 끝내두기 위한 시각 — 바꾸려면 `src/cronPlan.js`의 `dailyExport` 조건을 바꿀 것.)
- 하루 3번(07:00·12:30·16:30 KST) Claude 예약 작업이 시트를 읽어 "Today 대시보드" 탭(Top 10 등)과 "CEO 보고" 탭(같은 Top 10의 전략 인사이트, 분류 열 = '회차 HH:mm')에 행을 추가한다(이 저장소 코드는 바꾸지 않음, 메일 없음). 앱은 `/api/admin/today-dashboard`·`/api/admin/ceo-report`로 읽는다. 옛 07:00 CEO 선정 작업·메일은 2026-12-07 중단.
- D1이 막혀도 보여야 하는 어드민 읽기 화면을 추가하면 `src/authFallback.js`의 `FALLBACK_PATHS`에도 넣는다.
- 테스트: `npm test` (node:test).
