-- user_permissions: per-member grants (server/lib/perms.js). `admin` is the source of truth for users.role: the triggers below
-- mirror it both ways, so role and the admin permission cannot disagree whichever one a writer touches.
CREATE TABLE user_permissions (
  uid        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  perm       TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  granted_by INTEGER,
  PRIMARY KEY (uid, perm)
);

INSERT INTO user_permissions (uid, perm, granted_at) SELECT id, 'admin', unixepoch() FROM users WHERE role = 'admin';

CREATE TRIGGER perm_admin_in AFTER INSERT ON user_permissions WHEN NEW.perm = 'admin'
BEGIN UPDATE users SET role = 'admin' WHERE id = NEW.uid AND role <> 'admin'; END;
CREATE TRIGGER perm_admin_out AFTER DELETE ON user_permissions WHEN OLD.perm = 'admin'
BEGIN UPDATE users SET role = 'member' WHERE id = OLD.uid AND role <> 'member'; END;
CREATE TRIGGER role_admin_new AFTER INSERT ON users WHEN NEW.role = 'admin'
BEGIN INSERT OR IGNORE INTO user_permissions (uid, perm, granted_at) VALUES (NEW.id, 'admin', unixepoch()); END;
CREATE TRIGGER role_admin_set AFTER UPDATE OF role ON users WHEN NEW.role = 'admin'
BEGIN INSERT OR IGNORE INTO user_permissions (uid, perm, granted_at) VALUES (NEW.id, 'admin', unixepoch()); END;
CREATE TRIGGER role_member_set AFTER UPDATE OF role ON users WHEN NEW.role <> 'admin'
BEGIN DELETE FROM user_permissions WHERE uid = NEW.id AND perm = 'admin'; END;
