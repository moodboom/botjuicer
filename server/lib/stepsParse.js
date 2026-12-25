// stepsParse.js: steps TEXT in the old steps-file format (ToDo.md, or the legacy ToDo.txt) read into a tree. It served the one-way conversion
// of steps to child tasks and still reads the step text handed over at a project's creation
// (lib/projects.js). A pure function: no database, no workspace. The format, as the removed editor's pt* functions read it: the dialect comes from the file name, a block starts at a marker in column 0 and
// runs to the next one or to the divider, an indented marker is a child, every other line of a block is text of the step above it.
// It only reads; the file is never rewritten (it stays in place as the rollback).
const LINE = {
  md: /^(\s*)- \[([ xX>-])\](?:[  ](.*))?$/,
  txt: /^(\s*)([-*>x❯])[  ](.*)$/,
};
const STATE = { md: { ' ': 'open', x: 'done', X: 'done', '>': 'prompt', '-': 'wontdo' }, txt: { '-': 'open', '*': 'done', '>': 'prompt', '❯': 'prompt', x: 'wontdo' } };
const isDone = (t) => /^[\s/=#*-]*\^\s*DONE\b/i.test(t);
const isAnchor = (t) => isDone(t) || /^[\s/=#*-]*v\s*TO ?DO\b/i.test(t);
const isRule = (t) => /^(=+|-{3,})$/.test(t) || /^\/\//.test(t);
const RESUME = /^resume\b\s*[—-]?\s*(?:\[seat\s*([0-9]+)\]\s*)?/i;
const CLAIM = /^\s*\u2691 seat [0-9]+ [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}\s*$/;
export const TITLE_MAX = 160, TITLE_CLIP = 120;
// The marker a session wrote in front of a step it added ("⏰ NEW STEP 2026-12-18: ..." or NEW TASK, the clock and the space after it optional).
export const STEP_PREFIX = /^\s*(?:\u23f0\uFE0F?\s*)?NEW\s+(?:STEP|TASK)\s+(\d{4}-\d{2}-\d{2})\s*:?\s*/; // upper case only: the files always wrote it so; the colon may come later
// ("NEW TASK 2026-07-24 morning queue (handoff): ..."): the marker and its day leave, the words after them stay
// The text without the marker, and the day it named: { text, added } (added '' when there was no marker; a marker with nothing after it stays).
export function stripPrefix(text) {
  const m = STEP_PREFIX.exec(text);
  if (!m || !text.slice(m[0].length).trim()) return { text, added: '' };
  return { text: text.slice(m[0].length), added: m[1] };
}
// A paragraph longer than TITLE_MAX: its start cut at a word, with an ellipsis.
export function clipTitle(para) {
  const head = para.slice(0, TITLE_CLIP + 1), at = head.lastIndexOf(' ');
  return `${head.slice(0, at > TITLE_CLIP / 2 ? at : TITLE_CLIP).trimEnd()}…`;
}

export const dialectOf = (file) => (/\.md$/i.test(file || '') || !file ? 'md' : 'txt');

const indentOf = (s) => s.replace(/\t/g, '  ').length;
const squash = (s) => s.replace(/\s+/g, ' ').trim();
const trimBlank = (a) => { const b = [...a]; while (b.length && !b[0].trim()) b.shift(); while (b.length && !b[b.length - 1].trim()) b.pop(); return b; };

// The title and the notes of one step from its lines (first = the text after the marker). A step is often a wrapped paragraph: the
// first paragraph is joined into one line. Short = it is the title and the rest is the notes; long = the title is its start, cut at
// a word, and the notes hold the whole text, so nothing is lost.
function titleAndNotes(lines) {
  const body = trimBlank(lines);
  const cut = body.findIndex((l) => !l.trim());
  const { text: para, added } = stripPrefix(squash((cut < 0 ? body : body.slice(0, cut)).join(' ')));
  const rest = trimBlank(cut < 0 ? [] : body.slice(cut)).join('\n');
  const by = added ? { added, by: 'session' } : {};
  if (para.length <= TITLE_MAX) return { title: para, notes: rest, ...by };
  return { title: clipTitle(para), notes: rest ? `${para}\n\n${rest}` : para, ...by };
}

function finish(node) {
  const { title, notes, added, by } = titleAndNotes(node.lines);
  return { title, notes, ...(added ? { added, by } : {}), state: node.state, ...(node.history ? { history: true } : {}), children: node.children.map(finish) };
}

// parseSteps(content, file) -> { tasks, resume, leftover }
//   tasks    [{ title, notes, state: 'open'|'done'|'prompt'|'wontdo', children: [...] }] in file order; a top step above the DONE
//            anchor also has history: true (the file is inverted: an unmarked item up there is an old note, not open work)
//   resume   [{ seat, text }]: the open resume items of checkpoint (an untagged one belongs to seat 1); they are not tasks
//   leftover the text no step owns (prose before the first step of a section, the block between the anchors), '' when none
export function parseSteps(content, file) {
  const d = dialectOf(file), re = LINE[d];
  const tops = [], loose = [];
  const lines0 = String(content ?? '').split(/\r?\n/);
  let above = lines0.some((l) => isDone(l.trim())); // a file with a DONE anchor: what stands above it is history
  let stack = []; // the open step and its open descendants, each { indent, state, lines, children }
  for (const raw of String(content ?? '').replace(/^﻿/, '').split(/\r?\n/)) {
    const t = raw.trim();
    const col0 = raw === raw.trimStart();
    if (isDone(t)) above = false;
    if (isAnchor(t) || (isRule(t) && (col0 || !stack.length))) { stack = []; continue; } // the divider region and rule lines end a block
    const m = re.exec(raw);
    if (m && (!indentOf(m[1]) || stack.length)) {
      const node = { indent: indentOf(m[1]), state: STATE[d][m[2]], lines: [m[3] || ''], children: [] };
      if (!node.indent) { node.history = above; tops.push(node); stack = [node]; continue; }
      while (stack.length > 1 && stack[stack.length - 1].indent >= node.indent) stack.pop();
      stack[stack.length - 1].children.push(node);
      stack.push(node);
      continue;
    }
    if (stack.length && CLAIM.test(raw)) continue; // a seat's claim on a step (todo-claim.py) is passing state, not text of the step
    if (!stack.length) { loose.push(raw); continue; }
    if (!t) { stack[stack.length - 1].lines.push(''); continue; }
    const ind = indentOf(raw.slice(0, raw.length - raw.trimStart().length));
    let i = stack.length - 1;
    while (i > 0 && stack[i].indent >= ind) i--; // the text of the deepest step it is indented under
    const owner = stack[i];
    if (i < stack.length - 1 && owner.lines[owner.lines.length - 1] !== '') owner.lines.push(''); // text after a child: its own paragraph
    stack = stack.slice(0, i + 1);
    owner.lines.push(raw.replace(/\t/g, '  ').slice(Math.min(ind, owner.indent + 2)).trimEnd());
  }
  const tasks = [], resume = [];
  for (const n of tops) {
    const first = n.lines[0] || '', r = n.state === 'prompt' ? RESUME.exec(first) : null;
    if (r) {
      const text = squash([first.slice(r[0].length), ...n.lines.slice(1)].join(' '));
      if (text) resume.push({ seat: Number(r[1]) || 1, text });
      continue;
    }
    tasks.push(finish(n));
  }
  return { tasks, resume, leftover: trimBlank(loose).join('\n') };
}

export const countSteps = (tasks) => tasks.reduce((n, t) => n + 1 + countSteps(t.children), 0);
