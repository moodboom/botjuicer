// seal.js: aes-256-gcm sealing of secrets at rest (the GitHub token). Replaces mam_github_encrypt/decrypt
// (sodium secretbox keyed from the WP salts) with MAM_SEAL_KEY, or a dev key file beside the database.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from './config.js';

let key = null;
let warned = false;

// The 32-byte key: MAM_SEAL_KEY (64 hex chars) or a generated dev key file under the data dir (warns once).
function sealKey() {
  if (key) return key;
  const env = process.env.MAM_SEAL_KEY || '';
  if (env) {
    if (!/^[0-9a-fA-F]{64}$/.test(env)) throw new Error('MAM_SEAL_KEY must be 64 hex characters (32 bytes)');
    return (key = Buffer.from(env, 'hex'));
  }
  const file = resolve(dirname(config.dbFile), 'seal.key');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  }
  if (!warned) { warned = true; console.warn(`MAM_SEAL_KEY not set: using the dev key ${file} (set MAM_SEAL_KEY in production)`); }
  return (key = Buffer.from(readFileSync(file, 'utf8').trim(), 'hex'));
}

// Seal a string -> base64(iv | tag | ciphertext).
export function seal(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', sealKey(), iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

// Unseal; '' for anything malformed or sealed under another key (the member simply reconnects).
export function unseal(b64) {
  try {
    const raw = Buffer.from(String(b64 || ''), 'base64');
    if (raw.length <= 28) return '';
    const d = createDecipheriv('aes-256-gcm', sealKey(), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch { return ''; }
}
