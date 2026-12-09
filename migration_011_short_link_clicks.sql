-- migration_011: 짧은 링크(/s/<id>) 클릭 로그 (2026-12-09 사용자 요청: 꼭 볼 기사 공유 후 어느 기사가 인기인지 파악)
-- 클릭 1번 = D1 쓰기 1행 (KV는 쓰지 않음). 기존 테이블은 건드리지 않고 새 테이블만 만든다.
-- is_bot = 1: 메신저·검색 봇의 링크 미리보기 요청(사람 클릭이 아님). 지우지 않고 표시만 해서 집계에서 뺀다.
CREATE TABLE IF NOT EXISTS short_link_clicks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id TEXT NOT NULL,
  clicked_at TEXT NOT NULL DEFAULT (datetime('now')),
  is_bot INTEGER NOT NULL DEFAULT 0,
  ua TEXT
);
CREATE INDEX IF NOT EXISTS idx_short_clicks_article ON short_link_clicks(article_id, clicked_at);
CREATE INDEX IF NOT EXISTS idx_short_clicks_time ON short_link_clicks(clicked_at);
