-- "Connect a model" (docs/design/connect-model.md, piece 1): a member's own model server (Ollama, LM Studio, ...) reached through the same relay as a
-- connected computer. machines.shell: 1 = a computer (a shell), 0 = a model-only machine (its authorized_keys line is restricted to one port forward;
-- it is invisible in the computers list and in context.md). models_conn: one row per connected model server; models_json = [{id, ctx}] as last
-- discovered (checked_at = unix seconds, 0 = never). connect_codes.purpose / target: the installer's mode and the validated 'host:port'.
ALTER TABLE machines ADD COLUMN shell INTEGER NOT NULL DEFAULT 1;
CREATE TABLE models_conn (
  id INTEGER PRIMARY KEY,
  uid INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  target_host TEXT NOT NULL,
  target_port INTEGER NOT NULL,
  runtime TEXT NOT NULL DEFAULT 'ollama',
  models_json TEXT NOT NULL DEFAULT '[]',
  checked_at INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE INDEX models_conn_uid ON models_conn(uid);
CREATE INDEX models_conn_machine ON models_conn(machine_id);
ALTER TABLE connect_codes ADD COLUMN purpose TEXT NOT NULL DEFAULT 'computer';
ALTER TABLE connect_codes ADD COLUMN target TEXT NOT NULL DEFAULT '';
