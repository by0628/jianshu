CREATE TABLE IF NOT EXISTS trees (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  owner_key_hash TEXT NOT NULL,
  unlock_at INTEGER NOT NULL,
  decor_tree TEXT,
  decor_topper TEXT,
  decor_lights TEXT,
  decor_bg TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES trees(id),
  nickname TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'bauble',
  sealed INTEGER NOT NULL DEFAULT 0,
  visibility TEXT,
  unlock_at INTEGER,
  image TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_tree ON messages(tree_id, created_at);
-- 旧库由 _worker.js ensureSchema 安全迁移：补列后
-- sealed=1 的旧信 visibility='private'，其余 'public'；
-- 旧信 unlock_at 补为迁移时树的 unlock_at。只补 NULL，不覆盖已迁移数据。
-- image 为图片留言的 data URL（前端压缩后存入），可见性与正文一致。
