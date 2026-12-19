CREATE TABLE IF NOT EXISTS trees (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  owner_key_hash TEXT NOT NULL,
  unlock_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  tree_id TEXT NOT NULL REFERENCES trees(id),
  nickname TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'bauble',
  sealed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_tree ON messages(tree_id, created_at);
