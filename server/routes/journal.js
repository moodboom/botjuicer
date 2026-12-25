// journal.js (routes): bp/v1/today and bp/v1/journal/day/<date>. Replaces bp_route_today and bp_route_journal_day.
import { ApiError, contentRev, isStale, staleBody, updatePost } from '../lib/posts.js';
import { daySlug, findDay, todayRow, validDate } from '../lib/journal.js';

// GET today: get-or-create today's day.
function today(req) {
  const d = todayRow(req.user.id);
  return { id: d.id, date: d.title, slug: daySlug(d.title, req.user.id), content: d.content, content_rev: contentRev(d.content) };
}

// GET journal/day/<date>: look up only (id 0 when the day does not exist yet).
function dayGet(req) {
  const d = findDay(req.user.id, req.params.date);
  return { id: d ? d.id : 0, date: d ? d.title : req.params.date, content: d ? d.content : '', content_rev: contentRev(d ? d.content : '') };
}

// POST journal/day/<date> {content, base?}: materialize the day on first edit and save. `base` = the content_rev the client loaded
// (of '' for a day it saw as not existing): 409 + the current state when another tab or device wrote the day meanwhile.
function dayPost(req, reply) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  let d = todayRow(req.user.id, req.params.date);
  if (isStale(d, b.base)) return reply.code(409).send(staleBody(d, 'This entry changed elsewhere since you loaded it.'));
  try { d = updatePost(req.user.id, d, { content: String(b.content ?? '') }); } catch (e) { throw new ApiError(422, 'bp_save_failed', e.message); }
  return { id: d.id, date: d.title, content: d.content, content_rev: contentRev(d.content) };
}

// Both verbs share the date check: 400 bp_bad_date for a non-calendar day.
function checked(handler) {
  return (req, reply) => {
    if (!validDate(req.params.date)) throw new ApiError(400, 'bp_bad_date', 'Invalid date.');
    return handler(req, reply);
  };
}

export async function journalRoutes(app) {
  app.get('/today', today);
  app.get('/journal/day/:date(^\\d{4}-\\d{2}-\\d{2}$)', checked(dayGet));
  app.post('/journal/day/:date(^\\d{4}-\\d{2}-\\d{2}$)', checked(dayPost));
}
