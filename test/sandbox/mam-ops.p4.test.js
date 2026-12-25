// Slice 4 of test/sandbox/mam-ops.test.js in its own process (the reason and the rules are at the top of that file).
// Registers nothing unless `npm test` asked for the split: a plain `node --test` of the big file already runs every slice.
if (process.env.MAM_OPS_SHARDS) { globalThis.__mamOpsPart = 4; await import('./mam-ops.test.js'); }
