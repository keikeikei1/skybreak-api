-- 0001 多游戏通用表（只做加法，不动旧表 saves/runs 数据）
-- 执行：wrangler d1 execute skybreak --remote --file=migrations/0001_multi_game.sql
-- 或经 Cloudflare API 对 D1 执行本文件全部语句。重复执行安全（IF NOT EXISTS）。

-- 通用云存档：一行一个账号一个游戏，整份存档一个 JSON，rev 乐观锁。
CREATE TABLE IF NOT EXISTS game_saves (
  game_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  save_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (game_id, user_id)
);

-- 通用成绩：一行一条，排行榜按 game_id+board 算，每用户取最佳。
-- score 用 REAL，竞速计时（越小越好）与分数（越大越好）都装得下，
-- 排序方向由 src/games.js 里 board 的 order 配置决定。
CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  board TEXT NOT NULL,
  score REAL NOT NULL,
  meta_json TEXT,
  week TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_scores_board
  ON scores(game_id, board, score DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_scores_board_asc
  ON scores(game_id, board, score ASC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_scores_week
  ON scores(game_id, board, week, score DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_scores_user
  ON scores(game_id, user_id, created_at DESC);
