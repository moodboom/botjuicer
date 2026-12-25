#!/usr/bin/env node
// make-maintenance.mjs: build deploy/compose/edge/maintenance.html - the page the edge (Caddyfile handle_errors) serves while the app
// container is being replaced during a roll. ONE self-contained file (the app is down, so nothing can be fetched from it): the page
// below with the mascot rig (journal-app/dashboard/mascot.js) inlined. Re-run after changing the rig or this template; a test
// (test/lib/maintenance.test.js) fails when the committed file is stale.   node dev/make-maintenance.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = ROOT + 'deploy/compose/edge/maintenance.html';

export function render() {
  const rig = readFileSync(ROOT + 'journal-app/dashboard/mascot.js', 'utf8').replace(/<\/script/gi, '<\\/script');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="theme-color" content="#14161a">
<title>Updating</title>
<style>
  html, body { height: 100%; margin: 0; }
  body { display: flex; align-items: center; justify-content: center; background: radial-gradient(1200px 700px at 50% 38%, #232838 0%, #14161a 62%); color: #e8ebf2;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; -webkit-font-smoothing: antialiased; overflow: hidden; }
  main { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 24px; text-align: center; animation: rise .5s ease-out both; }
  #face { width: min(46vmin, 320px); height: min(46vmin, 320px); filter: drop-shadow(0 18px 40px rgba(0, 0, 0, .45)); margin-bottom: 18px; }
  h1 { margin: 0; font-size: clamp(22px, 3.4vmin, 30px); font-weight: 650; letter-spacing: -.01em; }
  p { margin: 0; max-width: 30em; color: #aab2c5; font-size: clamp(14px, 2vmin, 16px); }
  .bar { width: min(60vw, 260px); height: 4px; border-radius: 4px; margin-top: 22px; background: rgba(255, 255, 255, .08); overflow: hidden; }
  .bar i { display: block; width: 40%; height: 100%; border-radius: 4px; background: linear-gradient(90deg, #a78bfa, #38bdf8, #34d399); animation: slide 1.4s ease-in-out infinite; }
  small { margin-top: 14px; color: #6f7890; font-size: 12px; min-height: 1.5em; }
  @keyframes slide { 0% { transform: translateX(-110%); } 100% { transform: translateX(260%); } }
  @keyframes rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .bar i, main { animation: none; } .bar i { width: 100%; opacity: .5; } }
</style>
</head>
<body>
<main>
  <div id="face" role="img" aria-label="The mascot, thinking"></div>
  <h1>Updating</h1>
  <p>A new version is rolling out. This page comes back by itself in a few seconds, and your terminal sessions keep running.</p>
  <div class="bar" aria-hidden="true"><i></i></div>
  <small id="st" aria-live="polite"></small>
</main>
<script>${rig}</script>
<script>
(function () {
  var face = document.getElementById('face'), st = document.getElementById('st'), rig = null, t0 = Date.now();
  try { rig = window.BPMascot.mount(face, { size: face.clientWidth || 280 }); rig.set('thinking'); rig.heat(3); } catch (e) { /* the text stands alone */ }
  // the app answers /healthz again -> reload whatever the visitor asked for
  function check() {
    fetch('/healthz', { cache: 'no-store' }).then(function (r) {
      if (r.ok) { if (rig) rig.set('aha'); st.textContent = 'Ready.'; setTimeout(function () { location.reload(); }, 500); return; }
      again();
    }, again);
  }
  function again() {
    var s = Math.round((Date.now() - t0) / 1000);
    if (s > 45) st.textContent = 'Still working on it (' + s + ' s). If this lasts, the operator has been at it longer than planned.';
    setTimeout(check, 1500);
  }
  setTimeout(check, 1200);
})();
</script>
</body>
</html>
`;
}

if (import.meta.url === new URL(process.argv[1], 'file://').href) {
  if (process.argv.includes('--check')) { if (readFileSync(OUT, 'utf8') !== render()) { console.error('maintenance.html is stale: run node dev/make-maintenance.mjs'); process.exit(1); } }
  else { writeFileSync(OUT, render()); console.log('wrote ' + OUT); }
}
