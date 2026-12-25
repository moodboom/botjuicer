// ops-run.js: start sandbox/bin/mam-ops from cached bytecode in tests that call it hundreds of times.
// Started plainly, python compiles the file's 4,900 lines again on every start: 75 of the 85 ms of one call. RUN is a python launcher
// that runs the SAME file as __main__ (same __file__, same argv[0], same __main__ block, same stdin / stdout / environment) from the
// bytecode python cached at the first start. The cache is in a temp dir of this process (never beside the source), removed at exit.
// test/sandbox/mam-ops.test.js still starts the file itself once (its first test), so the shebang path stays covered.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const OPS = resolve(import.meta.dirname, '../../sandbox/bin/mam-ops');
const PYC = mkdtempSync(join(tmpdir(), 'mo-pyc-'));
export const RUN = join(PYC, 'run');
writeFileSync(RUN, `#!/usr/bin/env python3
import sys, importlib.machinery, __main__
sys.pycache_prefix = ${JSON.stringify(PYC)}; sys.argv[0] = __main__.__file__ = ${JSON.stringify(OPS)}
exec(importlib.machinery.SourceFileLoader('__main__', sys.argv[0]).get_code('__main__'), __main__.__dict__)
`, { mode: 0o755 });
process.on('exit', () => rmSync(PYC, { recursive: true, force: true }));
