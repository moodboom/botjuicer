// licence-count.mjs: the packages of a lock file, counted by licence (the numbers of NOTICE.md "Node packages").
// Usage: node dev/licence-count.mjs [package-lock.json ...]   (default: the root lock file and the two tool lock files)
// A package's licence is the `license` field of its entry in the lock file; when the lock file has none it is read from
// node_modules/<path>/package.json, and "unknown" is printed when that is missing too.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const files = process.argv.slice(2).length ? process.argv.slice(2) : ['package-lock.json', 'sandbox/tools/webmcp/package-lock.json', 'sandbox/tools/firecrawl/package-lock.json'];
for (const f of files) {
  const lock = JSON.parse(readFileSync(f, 'utf8')), by = new Map();
  let n = 0;
  for (const [path, p] of Object.entries(lock.packages || {})) {
    if (!path) continue; // the project itself
    let lic = p.license;
    if (!lic) { try { lic = JSON.parse(readFileSync(join(dirname(f), path, 'package.json'), 'utf8')).license; } catch { /* not installed */ } }
    lic = typeof lic === 'string' ? lic : lic && lic.type ? lic.type : 'unknown';
    n++; by.set(lic, [...(by.get(lic) || []), path.replace(/^.*node_modules\//, '') + (p.dev ? ' (dev)' : '')]);
  }
  console.log(`${f}: ${n} packages`);
  for (const [lic, names] of [...by].sort((a, b) => b[1].length - a[1].length)) console.log(`  ${lic}: ${names.length}${names.length <= 6 ? ` (${names.join(', ')})` : ''}`);
}
