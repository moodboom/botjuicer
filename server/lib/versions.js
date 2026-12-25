// versions.js: the saved versions of a todo or a journal day (table `revisions`, written by posts.js snapshot) as the page reads them:
// the History panel and Ctrl+Z past what the page holds in memory. Per member (ownedPost); a trashed post serves none.
//   listVersions -> newest first [{ id, at, by, title, size, excerpt }]   (at = unix seconds; by = 'you' | 'session' | null)
//   getVersion   -> { id, at, title, content }                           (title null = not known for that version)
//   restoreVersion -> { ok, id, content, content_rev, title, before, after } (before = the version holding the replaced state, after = the
//   newest version once restored): that body (and the title, when known, of a todo) becomes the current content through the normal update path, so the
//   state it replaces is a version itself and the restore can be undone.
import { all, get, run } from './db.js';
import { contentRev, notFound, snapshot, updatePost, ownedPost } from './posts.js';
import { notesText } from './taskTree.js';

const EXCERPT = 120;
export const excerptOf = (html) => { const t = notesText(html).replace(/\s+/g, ' ').trim(); return t.length > EXCERPT ? t.slice(0, EXCERPT - 1) + '…' : t; };

function postOf(uid, id) {
  const row = ownedPost(uid, id);
  if (!row || row.status === 'trash' || (row.type !== 'todo' && row.type !== 'journal')) throw notFound();
  return row;
}
function versionOf(row, vid) {
  const n = Number(vid);
  const v = Number.isInteger(n) && n > 0 ? get('SELECT * FROM revisions WHERE id = :vid AND post_id = :id', { vid: n, id: row.id }) : null;
  if (!v) throw notFound();
  return v;
}

export function listVersions(uid, id) {
  const row = postOf(uid, id);
  return all('SELECT id, created_at, title, made_by, content FROM revisions WHERE post_id = :id ORDER BY id DESC', { id: row.id })
    .map((v) => ({ id: v.id, at: v.created_at, by: v.made_by || null, title: v.title, size: v.content.length, excerpt: excerptOf(v.content) }));
}

export function getVersion(uid, id, vid) {
  const v = versionOf(postOf(uid, id), vid);
  return { id: v.id, at: v.created_at, title: v.title, content: v.content };
}

const newestId = (id) => get('SELECT id FROM revisions WHERE post_id = :id ORDER BY id DESC LIMIT 1', { id })?.id ?? null;
export function restoreVersion(uid, id, vid) {
  const row = postOf(uid, id), v = versionOf(row, vid);
  snapshot(row.id, row.content, row.title); // what is there now is a version before it is replaced (a no-op when it already is the newest)
  const before = newestId(row.id); // the version that holds the state the restore replaces: the page's Undo restores exactly this one
  run("UPDATE revisions SET mark = 'restore' WHERE id = :id", { id: before }); // a later save never merges into it
  const f = { content: v.content };
  if (row.type === 'todo' && v.title !== null && v.title.trim()) f.title = v.title; // a journal day's title is its date
  let fresh, titleWanted;
  try { fresh = updatePost(uid, row, f); } catch (e) { // an old title that would rename folders: the notes come back and the answer says which title is still wanted (`title_wanted`): the page renames through the rename route, which asks first (2026-12-22)
    if (!(e && e.code === 'bp_move_files' && f.title !== undefined)) throw e;
    titleWanted = f.title; delete f.title; fresh = updatePost(uid, row, f);
  }
  // after = the newest version once restored: when the newest is another one later, the item changed since (the Undo is refused then)
  const after = newestId(row.id);
  run("UPDATE revisions SET mark = 'restore' WHERE id = :id", { id: after }); // nor into the restored text: a later save is a version of its own
  return { ok: true, id: fresh.id, content: fresh.content, content_rev: contentRev(fresh.content), title: fresh.title, before, after, ...(titleWanted ? { title_wanted: titleWanted } : {}) };
}
