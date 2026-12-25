// fake-whisper.js: a stand-in whisper daemon for the curl suites. Usage: node dev/stubs/fake-whisper.js; prints MAM_WHISPER_PORT=<port>
// and MAM_WHISPER_DIR=<spool dir>. Protocol like the real one: "<wav path>\n" in, one JSON line out ("hello <wav bytes>").
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'fw-'));
const srv = createServer((s) => {
  let buf = '';
  s.on('data', (d) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    let out;
    try { out = { ok: true, text: 'hello ' + readFileSync(buf.slice(0, i)).length }; } catch { out = { ok: false, error: 'no such file' }; }
    s.end(JSON.stringify(out) + '\n');
  });
  s.on('error', () => {});
});
srv.listen(0, '127.0.0.1', () => { console.log(`MAM_WHISPER_PORT=${srv.address().port}`); console.log(`MAM_WHISPER_DIR=${dir}`); });
