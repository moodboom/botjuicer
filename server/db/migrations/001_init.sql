-- 001_init: the whole control-plane schema (replaces the WordPress tables; design: node-app skill "Data model").
CREATE TABLE users (
  id           INTEGER PRIMARY KEY,
  login        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email        TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash    TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member','admin')),
  verified_at  INTEGER,
  created_at   INTEGER NOT NULL
);

CREATE TABLE user_kv (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key     TEXT NOT NULL,
  value   TEXT NOT NULL            -- JSON
);
CREATE UNIQUE INDEX user_kv_uk ON user_kv(user_id, key);

-- user_id is NULL for an anonymous session (it exists only to carry the login-form CSRF token).
CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,     -- 32 random bytes, hex; the mam_sess cookie value
  user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  ua         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE tokens (
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('verify','reset')),
  hash       TEXT NOT NULL,        -- sha256 hex of the emailed token
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind)
);
CREATE INDEX tokens_hash ON tokens(hash);

CREATE TABLE posts (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL CHECK (type IN ('todo','journal','chat')),
  parent_id  INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  title      TEXT NOT NULL DEFAULT '',
  content    TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'publish' CHECK (status IN ('publish','private','draft','bp_archived','trash')),
  menu_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX posts_user_type_status ON posts(user_id, type, status);
CREATE INDEX posts_parent ON posts(parent_id);
CREATE UNIQUE INDEX posts_journal_title ON posts(user_id, title) WHERE type = 'journal';

CREATE TABLE post_kv (
  post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  key     TEXT NOT NULL,
  value   TEXT NOT NULL            -- JSON
);
CREATE UNIQUE INDEX post_kv_uk ON post_kv(post_id, key);

CREATE TABLE links (
  src_post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('post','proj')),
  target      TEXT NOT NULL
);
CREATE INDEX links_src ON links(src_post_id);
CREATE INDEX links_target ON links(kind, target);

CREATE TABLE revisions (
  id         INTEGER PRIMARY KEY,
  post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  content    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX revisions_post ON revisions(post_id, id);

CREATE TABLE throttle (
  key   TEXT PRIMARY KEY,          -- ip or login
  fails INTEGER NOT NULL DEFAULT 0,
  until INTEGER NOT NULL DEFAULT 0
);
