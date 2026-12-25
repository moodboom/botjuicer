// oneshot.js: bp_claude_send() - one blocking bridge call (compaction, the latent POST todo/<id>/chat route).
// The bridge's one-shot protocol: one JSON object on stdin, claude's `--output-format json` result on stdout.
import { spawn } from 'node:child_process';
import { ApiError } from '../lib/posts.js';
import { bridgeEnv, bridgePath } from './warm.js';
import { recordUsage } from './turn.js';

// -> {reply, session_id, cost_usd}; ApiError 502 like PHP (bridge failed / bad output / Claude error), usage recorded even
// for a failed turn (it may have billed tokens).
export function claudeSend(uid, prompt, sessionId = '', model = '') {
  return new Promise((ok, fail) => {
    let out = '', err = '', done = false;
    const p = spawn(bridgePath(), [], { env: bridgeEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => { p.kill('SIGKILL'); finish(fail, new ApiError(502, 'bp_bridge_failed', 'Claude bridge timed out.')); }, (Number(process.env.MAM_CHAT_ONESHOT_S) > 0 ? Number(process.env.MAM_CHAT_ONESHOT_S) : 200) * 1000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => finish(fail, new ApiError(500, 'bp_exec', `Could not start the Claude bridge: ${e.message}`)));
    p.stdin.on('error', () => {});
    p.on('close', (code) => {
      if (code !== 0) return finish(fail, new ApiError(502, 'bp_bridge_failed', `Claude bridge exited ${code}${err.trim() ? ': ' + err.trim().slice(-300) : ''}`));
      let data = null;
      try { data = JSON.parse(out); } catch { /* reported below */ }
      if (Array.isArray(data)) data = data.findLast?.((m) => m && m.type === 'result') ?? null; // --verbose prints an event array
      if (!data || typeof data !== 'object') return finish(fail, new ApiError(502, 'bp_bad_output', 'Claude bridge returned unparseable output.'));
      if (data.usage || data.total_cost_usd !== undefined) recordUsage(uid, data);
      if (data.is_error) return finish(fail, new ApiError(502, 'bp_claude_error', 'Claude error: ' + (data.result ?? 'unknown')));
      return finish(ok, { reply: String(data.result ?? ''), session_id: String(data.session_id ?? ''), cost_usd: data.total_cost_usd ?? null });
    });
    p.stdin.end(JSON.stringify({ message: prompt, session_id: sessionId || null, model: model || null, user_id: uid }));
  });
}
