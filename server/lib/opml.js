// opml.js: read an OPML outline (Workflowy and other outliners export it) and plan it as todos. Pure functions, no I/O, no XML library:
// a file is untrusted, so the reader is small, iterative (a hostile 200k-deep file must not blow the stack) and refuses what it does not
// need (DOCTYPE / ENTITY = entity-expansion attacks). parseOpml gives the tree with the XML layer decoded; planImport turns it into plain
// text and then into the todo content format (HTML, escaped here: nothing from the file is ever markup in the app).
export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_DEPTH = 100;
const MAX_ELEMENTS = 200; // open elements of any name at once (outlines are held to MAX_DEPTH, the rest is just a bound)

export class OpmlError extends Error {}
const refuse = (msg) => { throw new OpmlError(msg); };

// ---- XML layer ----------------------------------------------------------------------------------------------------------

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const cp = (n) => (Number.isInteger(n) && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '�');
// The five XML entities and numeric character references; anything else (an HTML name like &nbsp;) is left for the HTML layer.
const xmlDecode = (s) => (s.indexOf('&') < 0 ? s : s.replace(/&(?:#x([0-9a-fA-F]{1,8})|#([0-9]{1,8})|(amp|lt|gt|quot|apos));/g,
  (m, h, d, n) => (n ? XML_ENT[n] : cp(h ? parseInt(h, 16) : parseInt(d, 10)))));

// <head><title> and the <outline> tree -> { title, nodes: [{ text, note, complete, children }] } (text / note = attribute values, XML layer
// decoded: they may still hold HTML, which planImport strips). Tolerant of unknown elements, comments and processing instructions.
export function parseOpml(input) {
  let s = String(input ?? '');
  if (s.length > MAX_BYTES) refuse('The file is larger than 10 MB.');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (!s.trim()) refuse('The file is empty.');
  if (/<!(?:DOCTYPE|ENTITY)/i.test(s)) refuse('This file declares entities (DOCTYPE), which is not accepted.');
  const n = s.length, stack = [], open = [], nodes = [];
  let i = 0, saw = false, title = null, titleBuf = null, depth = 0;
  const inTitle = () => stack.length >= 2 && stack[stack.length - 1] === 'title' && stack[stack.length - 2] === 'head';
  const pop = (name) => { // close the nearest open `name` and everything inside it; an end tag that matches nothing is ignored
    const at = stack.lastIndexOf(name);
    if (at < 0) return;
    while (stack.length > at) {
      const t = stack.pop();
      if (t === 'outline') { open.pop(); depth--; }
      if (t === 'title' && titleBuf !== null && stack[stack.length - 1] === 'head' && title === null) { title = xmlDecode(titleBuf); titleBuf = null; }
    }
  };
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { if (inTitle() && titleBuf !== null && titleBuf.length < 10000) titleBuf += s.slice(i, i + 10000); break; }
    if (lt > i && inTitle() && titleBuf !== null && titleBuf.length < 10000) titleBuf += s.slice(i, Math.min(lt, i + 10000));
    const c = s[lt + 1];
    if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); if (e < 0) break; i = e + 3; continue; }
    if (s.startsWith('<![CDATA[', lt)) {
      const e = s.indexOf(']]>', lt + 9); if (e < 0) break;
      if (inTitle() && titleBuf !== null && titleBuf.length < 10000) titleBuf += s.slice(lt + 9, e).replace(/&/g, '&amp;').replace(/</g, '&lt;');
      i = e + 3; continue;
    }
    if (c === '?') { const e = s.indexOf('?>', lt + 2); if (e < 0) break; i = e + 2; continue; }
    if (c === '!') { const e = s.indexOf('>', lt + 2); if (e < 0) break; i = e + 1; continue; }
    if (c === '/') {
      const e = s.indexOf('>', lt + 2); if (e < 0) break;
      pop(s.slice(lt + 2, e).trim().toLowerCase());
      i = e + 1; continue;
    }
    const nm = /[^\s/>]+/y; nm.lastIndex = lt + 1;
    const m = nm.exec(s);
    if (!m) { i = lt + 1; continue; } // a stray '<'
    const name = m[0].toLowerCase();
    let p = nm.lastIndex, selfClose = false, closed = false;
    const attrs = Object.create(null);
    while (p < n) { // attributes, single or double quoted (or bare), up to '>' or '/>'
      while (p < n && /\s/.test(s[p])) p++;
      if (s[p] === '>') { p++; closed = true; break; }
      if (s[p] === '/') { if (s[p + 1] === '>') { selfClose = true; p += 2; closed = true; break; } p++; continue; }
      const an = /[^\s=/>]+/y; an.lastIndex = p;
      const a = an.exec(s);
      if (!a) { p++; continue; }
      p = an.lastIndex;
      while (p < n && /\s/.test(s[p])) p++;
      let v = '';
      if (s[p] === '=') {
        p++;
        while (p < n && /\s/.test(s[p])) p++;
        const q = s[p];
        if (q === '"' || q === "'") { const e = s.indexOf(q, p + 1); if (e < 0) { p = n; break; } v = s.slice(p + 1, e); p = e + 1; }
        else { const bv = /[^\s>]+/y; bv.lastIndex = p; const b = bv.exec(s); if (b) { v = b[0]; p = bv.lastIndex; } }
      }
      if (name === 'outline') attrs[a[0]] = v;
    }
    if (!closed) break; // an unterminated tag at the end of the file
    i = p;
    if (name === 'opml') saw = true;
    if (name === 'outline') {
      if (depth + 1 > MAX_DEPTH) refuse(`The outline is nested more than ${MAX_DEPTH} levels deep.`);
      const top = stack[stack.length - 1], here = top === 'outline' ? open[open.length - 1] : null;
      if (top === 'body' || top === 'opml' || here) {
        const node = { text: xmlDecode(attrs.text ?? attrs.title ?? ''), note: xmlDecode(attrs._note ?? ''), complete: xmlDecode(attrs._complete ?? '').toLowerCase() === 'true', children: [] };
        (here ? here.children : nodes).push(node);
        if (!selfClose) { stack.push('outline'); open.push(node); depth++; }
      } else if (!selfClose) { stack.push('outline'); open.push(null); depth++; } // an outline where none belongs (in <head>, say): ignored with everything in it, but it still closes
      continue;
    }
    if (selfClose) continue;
    if (stack.length >= MAX_ELEMENTS) refuse(`The file is nested more than ${MAX_ELEMENTS} elements deep.`);
    stack.push(name);
    if (name === 'title' && stack[stack.length - 2] === 'head' && title === null) titleBuf = '';
  }
  if (!saw) refuse('This is not an OPML outline file.');
  return { title: title ?? '', nodes };
}

// ---- text layer ---------------------------------------------------------------------------------------------------------

const HTML_ENT = { nbsp: ' ', copy: '©', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·', trade: '™', reg: '®', euro: '€' };
const htmlDecode = (s) => (s.indexOf('&') < 0 ? s : s.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#([0-9]{1,8})|([a-zA-Z]{2,8}));/g,
  (m, h, d, nme) => (nme ? (XML_ENT[nme] ?? HTML_ENT[nme] ?? m) : cp(h ? parseInt(h, 16) : parseInt(d, 10)))));
const BLOCK = new Set(['br', 'p', 'div', 'li', 'ul', 'ol', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote']);
const DROP = new Set(['script', 'style']); // their content is code, not text
const safeUrl = (u) => { u = u.trim(); return /^https?:\/\/[^\s<>"'\u0000-\u001f]+$/i.test(u) && /^https?:$/.test(((() => { try { return new URL(u).protocol; } catch { return ''; } })())) ? u : ''; };

// Markup to visible text, iteratively: tags dropped (<br> and block tags become a newline), HTML entities decoded once, <a href>label</a>
// kept as `label (URL)` when URL is http(s) and as the bare label otherwise. A '<' that does not open a tag stays a literal '<'.
// The result is PLAIN TEXT: the caller must escape it for whatever it is put into.
export function htmlToText(raw) {
  const s = String(raw ?? ''), n = s.length;
  if (s.indexOf('<') < 0) return clean(htmlDecode(s));
  let out = '', i = 0, drop = '';
  const links = [];
  while (i < n) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { if (!drop) out += htmlDecode(s.slice(i)); break; }
    if (lt > i && !drop) out += htmlDecode(s.slice(i, lt));
    if (s.startsWith('<!--', lt)) { const e = s.indexOf('-->', lt + 4); if (e < 0) break; i = e + 3; continue; }
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(s.slice(lt, lt + 40));
    let e = -1;
    if (m) { // the tag ends at the first '>' outside quotes; none at all = the rest is text
      let q = '';
      for (let p = lt + m[0].length; p < n; p++) {
        const ch = s[p];
        if (q) { if (ch === q) q = ''; } else if (ch === '"' || ch === "'") q = ch; else if (ch === '>') { e = p; break; }
      }
      if (e < 0) { if (!drop) out += htmlDecode(s.slice(lt)); break; }
    }
    if (!m) { if (!drop) out += '<'; i = lt + 1; continue; }
    const closing = m[1] === '/', name = m[2].toLowerCase();
    if (drop) { if (closing && name === drop) drop = ''; i = e + 1; continue; }
    if (!closing && DROP.has(name) && !/\/\s*$/.test(s.slice(lt, e))) drop = name;
    else if (BLOCK.has(name)) out += '\n';
    else if (name === 'a') {
      if (!closing) { const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(s.slice(lt, e)); links.push({ at: out.length, url: h ? safeUrl(htmlDecode(xmlDecode(h[1] ?? h[2] ?? h[3] ?? ''))) : '' }); }
      else if (links.length) {
        const l = links.pop(), label = out.slice(l.at).trim();
        if (l.url && label !== l.url) out += label ? ` (${l.url})` : l.url;
      }
    }
    i = e + 1;
  }
  return clean(out);
}
// Control characters and lone surrogates out; newlines and tabs stay; each line trimmed, no run of blank lines.
function clean(t) {
  t = t.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029\ufeff]/g, '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ');
  return t.split('\n').map((l) => l.replace(/ {2,}/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
const oneLine = (raw) => htmlToText(raw).replace(/\s+/g, ' ').trim();

// ---- storage format -----------------------------------------------------------------------------------------------------

// A todo's content is the editor's HTML (contentEditable innerHTML: <p>, <br>, <ul>/<li>; the SPA shows a body holding '<' as is).
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const para = (t) => `<p>${t.split('\n').map(esc).join('<br>')}</p>`;
const cut = (s, max) => { if (s.length <= max) return s; const a = Array.from(s.slice(0, max * 2 + 2)); return a.length > max || s.length > max * 2 + 2 ? a.slice(0, max - 1).join('') + '\u2026' : s; }; // by code points
const TITLE_MAX = 200, NO_TITLE = 'Imported outline', NO_NAME = '(untitled)';
const GENERIC = /^(untitled|untitled outline|outline|export|opml|new document|document|workflowy|workflowy export)$/i;

// Prune the tree (iterative, post-order): skipped completed subtrees and empty bullets go; what stays is plain text.
function prune(roots, completed, stats) {
  const top = [], stack = [{ list: roots, i: 0, kept: top, item: null }];
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f.i >= f.list.length) {
      stack.pop();
      if (!stack.length || !f.item) continue;
      const it = f.item;
      if (!it.title && !it.note && !it.kids.length) stats.dropped++; else stack[stack.length - 1].kept.push(it);
      continue;
    }
    const nd = f.list[f.i++];
    if (nd.complete && !completed) { // the whole subtree, counted bullet by bullet
      for (const q = [nd]; q.length;) { const x = q.pop(); stats.skippedCompleted++; for (const k of x.children) q.push(k); }
      continue;
    }
    const it = { title: oneLine(nd.text), note: htmlToText(nd.note), done: nd.complete, kids: [] };
    stack.push({ list: nd.children, i: 0, kept: it.kids, item: it });
  }
  return top;
}
// A bullet's descendants as a nested <ul>, iteratively; each keeps its note, a completed one is prefixed "✓ ".
function listHtml(items) {
  let h = '<ul>';
  const stack = [{ list: items, i: 0 }];
  while (stack.length) {
    const f = stack[stack.length - 1];
    if (f.i >= f.list.length) {
      stack.pop(); h += '</ul>';
      if (stack.length) h += '</li>';
      continue;
    }
    const it = f.list[f.i++];
    h += '<li>' + (it.done ? '✓ ' : '') + esc(it.title) + (it.note ? '<br>' + it.note.split('\n').map(esc).join('<br>') : '');
    if (it.kids.length) { stack.push({ list: it.kids, i: 0 }); h += '<ul>'; } else h += '</li>';
  }
  return h;
}

// parsed -> { parentTitle, todos: [{ title, content, done }], skippedCompleted, dropped }: one todo per top-level bullet (title = its text,
// at most 200 chars, the whole text first in the body when cut; body = its note, then the descendants as a nested list).
export function planImport(parsed, { completed = false, fileName = '', today = new Date().toISOString().slice(0, 10) } = {}) {
  const stats = { skippedCompleted: 0, dropped: 0 };
  const items = prune(parsed?.nodes ?? [], !!completed, stats);
  const todos = items.map((it) => {
    const parts = [];
    let title = it.title || NO_NAME;
    const short = cut(title, TITLE_MAX);
    if (short !== title) { parts.push(para(title)); title = short; }
    if (it.note) parts.push(para(it.note));
    if (it.kids.length) parts.push(listHtml(it.kids));
    return { title, content: parts.join(''), done: it.done };
  });
  const base = String(fileName ?? '').split(/[\\/]/).pop().replace(/\.[^.]*$/, '');
  const name = [oneLine(parsed?.title), oneLine(base)].find((t) => t && !GENERIC.test(t)) || NO_TITLE;
  return { parentTitle: `${cut(name, 150)} (imported ${today})`, todos, skippedCompleted: stats.skippedCompleted, dropped: stats.dropped };
}
