# 이벤트 레이더 — 일정표와 설계 (2026-12-12)

글로벌 행사·제품 공개 일정을 관리하고, 일정에 맞춰 뉴스 피드를 자동으로 켜고 끄며, 출시 전·중·후 기사를 모아 분석한다.

## 일정표 (2026-12-12 기준)

| 시작 | 이벤트 | 날짜 | 자동 수집 시작 | 볼 것 |
|---|---|---|---|---|
| 2027-01-06~09 | CES 2027 | 확정 ([CTA](https://www.cta.tech/events/ces-2027/)) | 12/9부터 (수집 중) | LG·삼성 AI홈, 홈 로봇, Matter, 중국 가전 |
| 2027-01-25~27 | AHR Expo (냉난방공조) | 확정 ([주최](https://ahrexpo.com)) | 1/18 | LG·삼성 HVAC, 히트펌프, 데이터센터 냉각 |
| 2027-01-27 | 삼성 갤럭시 언팩 (S27) | **예상** (1~2월, 초청장 전) | 1/6 | 갤럭시 AI, 웨어러블, SmartThings |
| 2027-03-01~04 | MWC 2027 | 확정 ([GSMA](https://www.gsma.com/solutions-and-impact/connectivity-for-good/mobile-for-development/gsma_events/mwc27-barcelona/)) | 2/15 | 통신사 AI홈, 온디바이스 AI |
| 2027-05-18~19 | Google I/O | **예상** | 5/4 | Gemini for Home, Google Home |
| 2027-06-07~11 | Apple WWDC | **예상** | 5/24 | 로봇 HomeView 공개 여부, Siri, HomeKit |
| 2027-09-03~07 | IFA 2027 | 확정 ([IFA](https://www.ifa-berlin.com)) | 8/13 | 유럽 가전·AI홈, 중국 업체 |
| 2027-12-11 | EU 사이버복원력법 전면 적용 | 확정 ([EU](https://digital-strategy.ec.europa.eu/en/factpages/cyber-resilience-act-implementation)) | 11/11 | 연결 가전 보안 요건·CE 인증 |
| 미정 | 애플 로봇형 HomeView | **예상** (2027년 말 목표, [블룸버그 보도 인용](https://qz.com/apple-robotic-homeview-2027-launch-smart-display-120926)) | — (기사만 모아 봄) | 가격, WWDC 사전 공개 |

## 동작

1. **일정**: 기본 목록은 `src/eventCatalog.js`. 앱에서 추가·날짜 수정·숨기기를 하면 KV `event_radar:v1`에 저장된다.
2. **자동 피드**: 기간에 든 이벤트 중 최대 2개(진행 중 → 중요도 → 가까운 순). `feeds.type='EVENT'` 피드를 처음 필요할 때 만들어 어드민이 구독하고,
   예고 → 현장 → 후속 단계에 따라 검색어만 바꾼다. 끝나면 수집에서 건너뛸 뿐 지우지 않는다. 보통 피드라서 시트·Top 10에도 들어간다.
3. **분석**: 보관 기사 제목에서 해당 행사 기사를 찾아 발행일로 전/중/후를 나누고, 같은 소식을 묶어(매체 수 표시) 기업·주제별로 센다. AI 모델은 쓰지 않는다(규칙 기반).
4. **새 일정 신호**: 최근 7일 기사 중 제목에 주요 기업 + 공개 날짜·초청장이 있는 것을 보여 주고, 앱에서 바로 일정으로 추가한다.

## API (어드민)

- `GET /api/admin/events`, `GET /api/admin/events/:id`, `GET /api/admin/events/signals`
- `POST /api/admin/events` `{name, start?, end?, kind?, company?, keywords?, dateStatus?, watch?}`
- `PATCH /api/admin/events/:id` `{start, end?, dateStatus?}` 또는 `{hidden:true}`

## 다음 후보 (아직 안 함)

- 행사 뒤 "예고된 것 vs 실제 발표" 요약문 자동 작성(Claude 예약 작업)
- 예고 단계에서 다음 행사 알림(D-7, D-1 푸시)
- 홈 에너지·AI 돌봄·AI홈 사업모델 키워드 피드 (검색 결과 확인 후)
