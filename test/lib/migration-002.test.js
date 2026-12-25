import { dir } from '../helpers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const db = await import('../../server/lib/db.js');

test('migration 002 drops ECS leftovers (task ARNs, task_def markers) and keeps a docker-shaped marker', () => {
  db.openDb(join(dir, 'mig002.sqlite'));
  const mk = (l) => db.run("INSERT INTO users (login, email, pass_hash, created_at) VALUES (:l, :e, 'x', 1)", { l, e: l + '@x.test' }).id;
  const [a, b, c] = [mk('a'), mk('b'), mk('c')];
  db.setUserKv(a, '_mam_sandbox_task', 'arn:t1');
  db.setUserKv(a, '_mam_sandbox_provisioned', { access_point: 'fsap-x', task_def: 'arn:td', at: 1 });
  db.setUserKv(b, '_mam_sandbox_provisioned', { runtime: 'docker', host: 'local', volume: 'mam-home-u2', at: 2 });
  db.setUserKv(c, '_mam_sandbox_task', 'arn:t2');
  db.run("DELETE FROM schema_migrations WHERE name = '002_runtime_docker.sql'");
  db.migrate();
  assert.equal(db.all("SELECT * FROM user_kv WHERE key = '_mam_sandbox_task'").length, 0);
  assert.equal(db.getUserKv(a, '_mam_sandbox_provisioned'), null);
  assert.equal(db.getUserKv(b, '_mam_sandbox_provisioned').volume, 'mam-home-u2');
  db.closeDb();
});
