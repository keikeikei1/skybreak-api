-- skybreak D1 建表（与线上真实结构同步，2026-12-16 核对）
-- 执行：wrangler d1 execute skybreak --file=schema.sql

-- 用户：一行一个账号。无密码登录，所以没有密码字段。
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  guest_id TEXT UNIQUE,
  display_name TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- 会话：token 只存 SHA-256 哈希，不存明文。
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 验证码：用完或过期即删，不留明文。
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_count_today INTEGER NOT NULL DEFAULT 1
);

-- 云存档：一行一个账号，整份存档一个 JSON。
CREATE TABLE IF NOT EXISTS saves (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  save_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  device_id TEXT NOT NULL
);

-- 单局成绩：一行一局，排行榜全从这里算，不另建榜表。
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  kills INTEGER NOT NULL,
  wave INTEGER NOT NULL,
  survived_sec INTEGER NOT NULL,
  boss_kills INTEGER NOT NULL,
  scrap INTEGER NOT NULL,
  week TEXT NOT NULL,
  verified INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  death_wave INTEGER,
  upgrades TEXT,
  revived INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_runs_user ON runs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_kills ON runs(week, kills DESC);
CREATE INDEX IF NOT EXISTS idx_runs_survival ON runs(week, survived_sec DESC);
CREATE INDEX IF NOT EXISTS idx_runs_boss ON runs(week, boss_kills DESC);
CREATE INDEX IF NOT EXISTS idx_runs_scrap ON runs(week, scrap DESC);
CREATE INDEX IF NOT EXISTS idx_runs_death_wave ON runs(death_wave);

-- 限流计数器：按邮箱/IP/窗口记数，窗口过期即删。
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (key, window_start)
);

-- ===== 多游戏通用表（migrations/0001_multi_game.sql） =====

-- 通用云存档：一行一个账号一个游戏。
CREATE TABLE IF NOT EXISTS game_saves (
  game_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  save_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (game_id, user_id)
);

-- 通用成绩：一行一条，排行榜按 game_id+board 算。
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
