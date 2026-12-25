// links-pure.js: the dependency-free helpers of the [[ palette (wlQueryBefore, wlFilter). A pure module (dev/spa-split/manifest.json
// "pure"): it imports nothing and touches no browser object, so node imports it as it is (test/lib/wikilinks-reduced.test.js).
// The "[[query" fragment ending at the caret, or null (no closing ]], no
// newline; 80-char cap keeps a stray "[[" from matching a whole paragraph).
export function wlQueryBefore(text) {
	var m = /\[\[([^\[\]\n]{0,80})$/.exec(String(text == null ? '' : text));
	return m ? m[1] : null;
}
// Rank targets for the palette. TYPED query: prefix matches first, then
// substring; ties → shorter label; cap 12 (precision). EMPTY query = "what am
// I most likely to link right now": recents first, then open todos in the
// user's own priority order (ctx.todoOrder = menu_order), then projects, then
// newest journal days; done/archived sink, open steps last; finished steps and directory tasks
// are left out (typed: a step ranks below the tasks, a finished one shows only for its full title); cap 30 (the palette scrolls —
// this is the browse list). The old empty-query behavior degenerated into
// "12 shortest titles" via the tie-break — that's the bug this fixes.
export function wlFilter(targets, q, cap, ctx) {
	q = String(q || '').toLowerCase();
	var rows = [];
	((targets && targets.todos) || []).forEach(function (t) {
		rows.push({ kind: 'todo', id: t.id, label: String(t.title || ''), dim: !!(t.done || t.archived), low: !!(t.step || t.dir), dir: !!t.dir }); // low = a step or a directory task
	});
	((targets && targets.journals) || []).forEach(function (j, i) {
		rows.push({ kind: 'journal', id: j.id, label: String(j.date || ''), jidx: i });
	});
	((targets && targets.projects) || []).forEach(function (p) {
		rows.push({ kind: 'project', id: p.id, path: String(p.path || ''), label: String(p.title || p.path || '') }); // the project's NAME (owner 2026-12-22); the path stays for the code
	});
	if (!q) {
		var rec = {}, ord = {};
		((ctx && ctx.recents) || []).forEach(function (r, i) { rec[r.type + ':' + r.id] = i; });
		((ctx && ctx.todoOrder) || []).forEach(function (id, i) { ord[id] = i; });
		rows.forEach(function (r) {
			var rk = rec[(r.kind === 'project' ? 'project' : 'todo') + ':' + r.id];
			if (r.kind !== 'journal' && rk != null) r.score = rk;                       // recently opened
			else if (r.low) r.score = (r.dim || r.dir) ? -1 : 6000;                    // open steps last; finished steps + directory tasks out
			else if (r.kind === 'todo' && !r.dim && ord[r.id] != null) r.score = 1000 + ord[r.id]; // open todos, user's order
			else if (r.kind === 'project') r.score = 2000;
			else if (r.kind === 'journal') r.score = 3000 + r.jidx;                    // newest day first
			else r.score = 5000;                                                       // done/archived last
		});
		rows = rows.filter(function (r) { return r.score >= 0; });
		rows.sort(function (a, b) { return (a.score - b.score) || a.label.localeCompare(b.label); });
		return rows.slice(0, cap || 30);
	}
	var out = [];
	rows.forEach(function (r) {
		if (!r.label) return;
		var i = r.label.toLowerCase().indexOf(q);
		if (i < 0) return;
		if (r.low && r.dim && r.label.toLowerCase() !== q) return; // a finished step only when its title is typed in full
		r.rank = (i === 0 ? 0 : 1) + (r.low ? 2 : 0);                // steps and directory tasks below the tasks
		out.push(r);
	});
	out.sort(function (a, b) {
		return (a.rank - b.rank) || (a.label.length - b.label.length) || a.label.localeCompare(b.label);
	});
	return out.slice(0, cap || 12);
}
