// claw-attention (the sandbox's Claude Code hook, python3): state file per session + the running-subagent list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HOOK = resolve('sandbox/bin/claw-attention');
const havePy = spawnSync('python3', ['--version']).status === 0;

test('claw-attention: agents follow SubagentStart/Stop and survive tool events AND the end of the turn (background agents)', { skip: !havePy && 'python3 not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-att-'));
  const env = { ...process.env, HOME: home }; delete env.TMUX; // no tmux: the key is the session_id
  const fire = (ev, extra = {}) => {
    const r = spawnSync('python3', ['-I', HOOK], { input: JSON.stringify({ hook_event_name: ev, session_id: 'sess1', cwd: '/w', ...extra }), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, ''); // hooks print nothing
  };
  const file = join(home, '.cache', 'claw-attention', 'sess1.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  try {
    fire('UserPromptSubmit'); assert.deepEqual([read().state, read().agents, read().cwd], ['working', [], '/w']);
    fire('SubagentStart', { agent_id: 'a1' }); fire('SubagentStart', { agent_id: 'a2' }); fire('SubagentStart', { agent_id: 'a2' }); // a repeat is one agent
    assert.deepEqual(read().agents, ['a1', 'a2']);
    fire('PreToolUse', { tool_name: 'Bash' }); assert.deepEqual([read().state, read().reason, read().agents], ['working', 'PreToolUse', ['a1', 'a2']]); // kept across tool events
    fire('SubagentStop', { agent_id: 'a1' }); assert.deepEqual(read().agents, ['a2']);
    fire('SubagentStop'); assert.deepEqual(read().agents, []); // no id: one agent fewer
    fire('SubagentStart', { agent_id: 'a3' }); fire('Stop'); // the turn ended (no transcript -> idle): a3 still runs in the background and keeps its gem
    assert.deepEqual([read().state, read().agents], ['idle', ['a3']]);
    fire('UserPromptSubmit'); assert.deepEqual(read().agents, ['a3']); fire('Stop'); // ... across the member's next prompt too
    // a subagent reporting in AFTER the turn ended (a background agent, Claude Code's own helpers) is not the session working again
    const ended = read().at;
    fire('SubagentStop', { agent_id: 'a3' }); assert.deepEqual([read().state, read().reason, read().at], ['idle', 'turn ended', ended]);
    fire('SubagentStart', { agent_id: 'a9' }); assert.deepEqual([read().state, read().agents], ['idle', ['a9']]);
    fire('PreToolUse', { tool_name: 'Bash' }); assert.equal(read().state, 'working'); // a real tool call is
    // each running subagent's model: the Agent call's PreToolUse names it (first in, first out), SubagentStart binds it to the id
    fire('SubagentStop', { agent_id: 'a9' }); fire('PreToolUse', { tool_name: 'Agent', tool_input: { model: 'x' } });
    fire('UserPromptSubmit', { transcript_path: '/t/sess1.jsonl' }); assert.deepEqual([read().pending, read().tdir], [[], '/t/sess1/subagents']); // an Agent call that never started is forgotten
    fire('PreToolUse', { tool_name: 'Agent', tool_input: { model: 'haiku' } }); fire('PreToolUse', { tool_name: 'Agent', tool_input: {} });
    fire('PreToolUse', { tool_name: 'Bash', tool_input: { model: 'x' } }); // not an agent call
    fire('SubagentStart', { agent_id: 'b1' }); fire('SubagentStart', { agent_id: 'b2' }); fire('SubagentStart', { agent_id: 'b3', model: 'opus' });
    assert.deepEqual([read().agents, read().models, read().pending], [['b1', 'b2', 'b3'], { b1: 'haiku', b2: '', b3: 'opus' }, []]);
    fire('SubagentStop', { agent_id: 'b1' }); assert.deepEqual(read().models, { b2: '', b3: 'opus' });
    assert.deepEqual(Object.keys(read().started), ['b2', 'b3']);
    fire('Stop'); assert.deepEqual([read().agents, read().models, read().pending], [['b2', 'b3'], { b2: '', b3: 'opus' }, []]);
    assert.equal(typeof read().pid, 'number'); // the session's claude process (0 when the hook has no such ancestor): mam-chatd counts its shells
    // doing = 'checkpoint' from a /checkpoint prompt or a Skill call, kept through the turn's tool events, dropped at Stop / the next prompt
    fire('UserPromptSubmit', { prompt: '/checkpoint clear' }); fire('PreToolUse', { tool_name: 'Bash' }); assert.equal(read().doing, 'checkpoint');
    fire('Stop'); assert.equal(read().doing, ''); assert.ok(Date.now() / 1000 - read().ck < 5); // ck outlives the turn (chatd holds the loop on it)
    fire('UserPromptSubmit', { prompt: 'save it all /checkpoint' }); assert.equal(read().doing, '');
    fire('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'checkpoint' } }); fire('PostToolUse', { tool_name: 'Skill' }); assert.equal(read().doing, 'checkpoint');
    fire('UserPromptSubmit', { prompt: 'next' }); assert.equal(read().doing, '');
    fire('SessionEnd'); assert.equal(existsSync(file), false); assert.equal(existsSync(file + '.lock'), false); // the lock goes too
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('claw-attention: a subagent event with no state file (after /clear fired SessionEnd, or before any prompt) creates no state', { skip: !havePy && 'python3 not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-att-'));
  const env = { ...process.env, HOME: home }; delete env.TMUX;
  const fire = (ev, extra = {}) => {
    const r = spawnSync('python3', ['-I', HOOK], { input: JSON.stringify({ hook_event_name: ev, session_id: 'sess1', cwd: '/w', ...extra }), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const file = join(home, '.cache', 'claw-attention', 'sess1.json');
  try {
    fire('SubagentStop', { agent_id: 'a1' }); assert.equal(existsSync(file), false); // never prompted
    fire('UserPromptSubmit'); fire('SubagentStart', { agent_id: 'a1' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).state, 'working');
    fire('SessionEnd'); assert.equal(existsSync(file), false); // /clear
    fire('SubagentStop', { agent_id: 'a1' }); assert.equal(existsSync(file), false); // the late stop of an agent the clear cut off: no busy mascot
    fire('SubagentStart', { agent_id: 'a2' }); assert.equal(existsSync(file), false);
    fire('UserPromptSubmit'); assert.equal(JSON.parse(readFileSync(file, 'utf8')).state, 'working'); // the next prompt starts a real turn
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('claw-attention: ctx follows a compaction (PostCompact) without touching the state; context_used never reports a pre-compaction reply', { skip: !havePy && 'python3 not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-att-'));
  const env = { ...process.env, HOME: home }; delete env.TMUX;
  const tp = join(home, 'sess1.jsonl');
  const fire = (ev, extra = {}) => {
    const r = spawnSync('python3', ['-I', HOOK], { input: JSON.stringify({ hook_event_name: ev, session_id: 'sess1', cwd: '/w', transcript_path: tp, ...extra }), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  };
  const file = join(home, '.cache', 'claw-attention', 'sess1.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const reply = (n, text = 'done.', side = false) => JSON.stringify({ type: 'assistant', isSidechain: side, message: { content: [{ type: 'text', text }], usage: { input_tokens: 10, cache_read_input_tokens: n - 30, cache_creation_input_tokens: 10, output_tokens: 10 } } });
  const boundary = (post) => JSON.stringify({ type: 'system', subtype: 'compact_boundary', isSidechain: false, compactMetadata: { trigger: 'auto', preTokens: 400000, ...(post === undefined ? {} : { postTokens: post }) } });
  const write = (...ls) => writeFileSync(tp, ls.join('\n') + '\n');
  try {
    write(reply(400000)); fire('UserPromptSubmit'); fire('Stop'); assert.deepEqual([read().state, read().ctx], ['idle', 400000]);
    const ended = read().at;
    // an idle compaction: the boundary carries postTokens -> that is ctx; state, reason and stamp stay
    write(reply(400000), boundary(19394)); fire('PostCompact', { trigger: 'auto', compact_summary: 's' });
    assert.deepEqual([read().state, read().reason, read().at, read().ctx], ['idle', 'turn ended', ended, 19394]);
    // a later Stop over the same tail (no reply since the boundary, e.g. a subagent reply only): the boundary, not the old reply
    write(reply(400000), boundary(19394), reply(900000, 'x', true)); fire('Stop'); assert.equal(read().ctx, 19394);
    // the next real reply wins again
    write(reply(400000), boundary(19394), reply(25000)); fire('Stop'); assert.equal(read().ctx, 25000);
    // a boundary without a token count -> 0 (bar hidden until the next reply), never the pre-compaction number
    write(reply(400000), boundary()); fire('UserPromptSubmit'); fire('PostCompact', { trigger: 'manual' });
    assert.deepEqual([read().state, read().reason, read().ctx], ['working', 'UserPromptSubmit', 0]); // mid-turn: still working
    fire('Stop'); assert.equal(read().ctx, 0);
    // the transcript has not caught up (no boundary after the last reply): 0, not the stale reply
    write(reply(400000)); fire('PostCompact', { trigger: 'auto' }); assert.deepEqual([read().state, read().ctx], ['idle', 0]);
    // an asking session stays asking
    write(reply(300000, 'Shall I go on?')); fire('Stop'); assert.deepEqual([read().state, read().ctx], ['asking', 300000]);
    write(reply(300000, 'Shall I go on?'), boundary(18000)); fire('PostCompact', { trigger: 'auto' });
    assert.deepEqual([read().state, read().reason, read().ctx], ['asking', 'question', 18000]);
    // no state file (never prompted, or after /clear): a compaction creates none
    fire('SessionEnd'); fire('PostCompact', { trigger: 'auto' }); assert.equal(existsSync(file), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

// What Claude Code 2.1.357 really fires for background agents (measured 2026-12-23, journal-claw skill "Terminal attention").
test('claw-attention: a subagent\'s own tool calls are not the session working; a stop removes only the agent it names; a resumed agent is listed again', { skip: !havePy && 'python3 not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-att-'));
  const env = { ...process.env, HOME: home }; delete env.TMUX;
  const tp = join(home, 'sess1.jsonl');
  const fire = (ev, extra = {}) => {
    const r = spawnSync('python3', ['-I', HOOK], { input: JSON.stringify({ hook_event_name: ev, session_id: 'sess1', cwd: '/w', transcript_path: tp, ...extra }), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  };
  const file = join(home, '.cache', 'claw-attention', 'sess1.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const say = (text) => writeFileSync(tp, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + '\n');
  try {
    // no state file: a subagent's tool call creates none (an agent that outlived /clear must not start a 'working' nothing ends)
    fire('PreToolUse', { tool_name: 'Bash', agent_id: 'z9' }); assert.equal(existsSync(file), false);
    fire('UserPromptSubmit'); fire('SubagentStart', { agent_id: 'a1' }); fire('SubagentStart', { agent_id: 'a2' });
    say('Shall I ship it?'); fire('Stop'); assert.deepEqual([read().state, read().agents], ['asking', ['a1', 'a2']]);
    const asked = read().at;
    // the agents go on working: their tool calls arrive with their agent_id and leave the question standing
    fire('PreToolUse', { tool_name: 'Bash', agent_id: 'a1' }); fire('PostToolUse', { tool_name: 'Bash', agent_id: 'a1' });
    assert.deepEqual([read().state, read().reason, read().at, read().agents], ['asking', 'question', asked, ['a1', 'a2']]);
    // Claude Code's own helper agent (prompt suggestion) stops without ever having started: nobody loses an entry
    fire('SubagentStop', { agent_id: 'helper7', agent_type: 'prompt_suggestion' }); assert.deepEqual(read().agents, ['a1', 'a2']);
    // a1 ends its turn (stopped), then is started again under the same id (its command finished / a message): listed again
    fire('SubagentStop', { agent_id: 'a1' }); assert.deepEqual([read().agents, Object.keys(read().stopped)], [['a2'], ['a1']]);
    fire('SubagentStop', { agent_id: 'a1' }); assert.deepEqual(read().agents, ['a2']); // a second stop of the same agent takes nobody else
    fire('SubagentStart', { agent_id: 'a1' }); assert.deepEqual([read().agents, read().stopped, read().state], [['a2', 'a1'], {}, 'asking']);
    // an agent the list lost is put back by its own tool call (and only the main loop's tool call means working)
    fire('SubagentStop', { agent_id: 'a2' }); fire('PostToolUse', { tool_name: 'Read', agent_id: 'a2' });
    assert.deepEqual([read().agents, read().state], [['a1', 'a2'], 'asking']);
    say('done.'); fire('UserPromptSubmit'); fire('Stop'); fire('PreToolUse', { tool_name: 'Bash', agent_id: 'a2' }); assert.deepEqual([read().state, read().reason], ['idle', 'turn ended']);
    fire('PreToolUse', { tool_name: 'Bash' }); assert.equal(read().state, 'working');
    fire('PreToolUse', { tool_name: 'Skill', tool_input: { skill: 'checkpoint' }, agent_id: 'a2' }); assert.equal(read().doing, ''); // a subagent's skill call is not the session's checkpoint
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('claw-attention: an agent that ends its turn on its own background command is waiting, not gone; Stop follows Claude Code\'s own list of running agents', { skip: !havePy && 'python3 not installed' }, () => {
  const home = mkdtempSync(join(tmpdir(), 'claw-att-'));
  const env = { ...process.env, HOME: home }; delete env.TMUX;
  const fire = (ev, extra = {}) => {
    const r = spawnSync('python3', ['-I', HOOK], { input: JSON.stringify({ hook_event_name: ev, session_id: 'sess1', cwd: '/w', ...extra }), env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
  };
  const read = () => JSON.parse(readFileSync(join(home, '.cache', 'claw-attention', 'sess1.json'), 'utf8'));
  const sub = (id) => ({ id, type: 'subagent', status: 'running' }), sh = (id) => ({ id, type: 'shell', status: 'running' });
  try {
    fire('UserPromptSubmit'); fire('PreToolUse', { tool_name: 'Agent', tool_input: { model: 'haiku' } }); fire('SubagentStart', { agent_id: 'a1' });
    fire('PostToolUse', { tool_name: 'Bash', tool_response: { backgroundTaskId: 'main1' } }); // the main loop's own background command: nobody waits on it
    fire('Stop', { background_tasks: [sub('a1'), sh('main1')] }); assert.deepEqual([read().state, read().agents], ['idle', ['a1']]);
    fire('PostToolUse', { tool_name: 'Bash', agent_id: 'a1', tool_response: { backgroundTaskId: 'sh1' } }); assert.deepEqual(read().bgsh, { sh1: 'a1' });
    // a1 ends its turn while its command runs (Claude Code still lists a1 itself as running in its own SubagentStop)
    fire('SubagentStop', { agent_id: 'a1', background_tasks: [sub('a1'), sh('main1'), sh('sh1')] });
    assert.deepEqual([read().agents, read().waiting, read().models, read().stopped, read().state], [[], { a1: ['sh1'] }, { a1: 'haiku' }, {}, 'idle']);
    assert.ok(read().wsince.a1 > 0);
    fire('UserPromptSubmit'); fire('Stop', { background_tasks: [sh('main1'), sh('sh1')] }); assert.deepEqual(read().waiting, { a1: ['sh1'] }); // still waiting across a turn
    // the command ends, Claude Code starts the agent again (same id): running, with its model
    fire('SubagentStart', { agent_id: 'a1' }); assert.deepEqual([read().agents, read().waiting, read().models], [['a1'], {}, { a1: 'haiku' }]);
    fire('SubagentStop', { agent_id: 'a1', background_tasks: [sub('a1'), sh('main1')] }); // its real end: no command of its own runs
    assert.deepEqual([read().agents, read().waiting, Object.keys(read().stopped)], [[], {}, ['a1']]);
    // a waiting agent whose command ended without a new start is dropped at the next list
    fire('SubagentStart', { agent_id: 'b1' }); fire('PostToolUse', { tool_name: 'Bash', agent_id: 'b1', tool_response: { backgroundTaskId: 'sh2' } });
    fire('SubagentStop', { agent_id: 'b1', background_tasks: [sub('b1'), sh('sh2')] }); assert.deepEqual(read().waiting, { b1: ['sh2'] });
    fire('UserPromptSubmit'); fire('Stop', { background_tasks: [] }); assert.deepEqual([read().waiting, read().bgsh], [{}, {}]);
    // Stop heals the list both ways: an agent Claude Code runs but the list lost is added, one it no longer runs is taken out
    fire('SubagentStart', { agent_id: 'ghost' }); fire('UserPromptSubmit'); fire('Stop', { background_tasks: [sub('lost1')] });
    assert.deepEqual([read().agents, Object.keys(read().stopped).includes('ghost')], [['lost1'], true]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
