import { BOOT, BP, api, deferLoading, el, state, toast } from './core.js';
import { bpOverflow } from './ui.js';
import { buildTopName, setTopTitle } from './shell.js';
import { showView } from './nav.js';
// ---- graph view (d3 force layout over the whole link/structure set) -----
var d3Promise = null;
function loadD3() {
	if (window.d3 && window.d3.forceSimulation) return Promise.resolve(window.d3);
	if (d3Promise) return d3Promise;
	d3Promise = new Promise(function (res, rej) {
		var s = document.createElement('script');
		s.src = BOOT.d3_url; s.async = true;
		s.onload = function () {
			if (window.d3 && window.d3.forceSimulation) res(window.d3);
			else { d3Promise = null; rej(new Error('d3 loaded but unusable')); }
		};
		s.onerror = function () { d3Promise = null; rej(new Error('could not load d3')); };
		document.head.appendChild(s);
	});
	return d3Promise;
}
// The graph's Steps / Finished switches live for the page's life (not stored): every visit starts with the reduced graph.
var graphSw = { steps: false, finished: false };
export function renderGraphView(box) {
	box.classList.add('bp-right--fill');
	// Header name "Mind Graph" as the same button the todo / project pages have: it opens the recents quick switcher (owner, 2026-11-09).
	setTopTitle(buildTopName(el('button', 'bp-top-name-txt', 'Mind Graph')));
	var head = el('div', 'bp-head');
	head.appendChild(el('h2', 'bp-ovf-keep', '🕸 Graph'));
	var ctr = el('div', 'bp-graph-controls bp-ovf-group');
	var OPTS = 'bp_graph_opts';
	var opts = { mentions: true, archived: false, singles: false };
	try { var so = JSON.parse(localStorage.getItem(OPTS) || 'null'); if (so && typeof so === 'object') opts = so; } catch (e) {}
	if (!opts.kinds || typeof opts.kinds !== 'object') opts.kinds = { journal: true, todo: true, project: true }; // kind chips (owner, 2026-11-09)
	var findQ = '', gfx = null; // the find box's query (lower-case) and the live drawing's hooks ({ view, pick }), set by draw()
	function tog(key, label, title) {
		var lb = el('label', 'bp-graph-tog'); lb.title = title;
		var cb = el('input'); cb.type = 'checkbox'; cb.checked = !!opts[key];
		cb.addEventListener('change', function () {
			opts[key] = cb.checked;
			try { localStorage.setItem(OPTS, JSON.stringify(opts)); } catch (e) {}
			draw();
		});
		lb.appendChild(cb); lb.appendChild(document.createTextNode(label));
		return lb;
	}
	ctr.appendChild(tog('mentions', 'mentions', 'Dashed edges where one page’s title appears in another’s text (unlinked)'));
	// Steps / Finished: server switches (graph?steps=1&focus=<selected id>, graph?finished=1), kept for the page's life only.
	function swTog(key, label, title, fn) {
		var lb = el('label', 'bp-graph-tog bp-graph-sw-' + key); lb.title = title;
		var cb = el('input'); cb.type = 'checkbox'; cb.checked = !!graphSw[key];
		cb.addEventListener('change', function () { graphSw[key] = cb.checked; fn(); });
		lb.appendChild(cb); lb.appendChild(document.createTextNode(label));
		return lb;
	}
	ctr.appendChild(swTog('steps', 'Steps', 'Show the steps of the selected task as nodes around it (a task shows how many open steps it has)', function () { if (gfx) gfx.steps(); }));
	ctr.appendChild(swTog('finished', 'Finished', 'Include finished and archived tasks', function () { draw(); }));
	ctr.appendChild(tog('singles', 'singles', 'Show unconnected nodes (no edges at the current toggles)'));
	// Kind chips: which node kinds take part (a hidden kind drops its nodes AND edges, so e.g. hiding journal days leaves the todo / project skeleton).
	function kindTog(kind, label, title) {
		var lb = el('label', 'bp-graph-tog bp-graph-kind'); lb.title = title;
		var cb = el('input'); cb.type = 'checkbox'; cb.checked = opts.kinds[kind] !== false;
		cb.addEventListener('change', function () {
			opts.kinds[kind] = cb.checked;
			try { localStorage.setItem(OPTS, JSON.stringify(opts)); } catch (e) {}
			draw();
		});
		lb.appendChild(cb); lb.appendChild(document.createTextNode(label));
		return lb;
	}
	ctr.appendChild(kindTog('journal', '📅', 'Journal days'));
	ctr.appendChild(kindTog('todo', '📝', 'Tasks'));
	ctr.appendChild(kindTog('project', '⚙', 'Projects'));
	// Find: typing dims every node whose title does not contain the text (matches keep their labels at any zoom); Enter selects the
	// best match (title starts with the text, else first match) and pans to it; Esc clears.
	var find = el('input', 'bp-graph-find'); find.type = 'search'; find.placeholder = 'find…'; find.title = 'Dim all but the nodes whose title contains this; Enter selects the best match';
	find.setAttribute('autocapitalize', 'off'); find.spellcheck = false;
	find.addEventListener('input', function () { findQ = find.value.trim().toLowerCase(); if (gfx) gfx.view(); });
	find.addEventListener('keydown', function (e) {
		if (e.key === 'Enter') { e.preventDefault(); if (gfx && findQ) gfx.pick(findQ); }
		else if (e.key === 'Escape') { e.preventDefault(); find.value = ''; findQ = ''; if (gfx) gfx.view(); find.blur(); }
	});
	ctr.appendChild(find);
	var fitBtn = el('button', 'bp-graph-fit', '⌖ fit'); fitBtn.type = 'button';
	fitBtn.title = 'Zoom to fit the whole graph';
	ctr.appendChild(fitBtn);
	var cnt = el('span', 'bp-graph-count');
	ctr.appendChild(cnt);
	head.appendChild(ctr);
	bpOverflow(head);
	box.appendChild(head);
	var pane = el('div', 'bp-graph');
	box.appendChild(pane);
	var sim = null, drawGen = 0;
	// The server sends the reduced graph (lib/wikilinks.js graph): steps are no nodes, finished tasks only with Finished, at most 600.
	function graphUrl(focus) {
		var p = [];
		if (opts.mentions) p.push('mentions=1');
		if (graphSw.finished) p.push('finished=1');
		if (graphSw.steps) { p.push('steps=1'); if (focus) p.push('focus=' + focus); }
		return BP + 'graph' + (p.length ? '?' + p.join('&') : '');
	}
	function draw() {
		var loaded = deferLoading(pane), t0 = performance.now(), gen = ++drawGen;
		gfx = null;
		Promise.all([loadD3(), api('GET', graphUrl(0))]).then(function (rr) {
			var d3 = rr[0], data = rr[1], tData = performance.now();
			loaded();
			if (state.view.type !== 'graph' || !document.body.contains(pane) || gen !== drawGen) return;
			if (sim) { sim.stop(); sim = null; }
			pane.innerHTML = '';
			var W = pane.clientWidth || 800, H = pane.clientHeight || 600;

			// Full sets (ghost reveal digs into these); visible sets honor the toggles. prep() runs again when Steps brings a
			// node's steps in: a node already drawn keeps its object (and so its place).
			var all = [], allByKey = {}, rawEdges = [], visNodes = [], baseLinks = [], focusId = 0;
			function prep(dt) {
				var prev = allByKey;
				all = (dt.nodes || []).map(function (n) { var o = prev[n.key]; if (o) { delete o.step; Object.assign(o, n); return o; } n.ghost = false; return n; });
				allByKey = {}; all.forEach(function (n) { allByKey[n.key] = n; });
				rawEdges = dt.edges || [];
				visNodes = all.filter(function (n) { return opts.kinds[n.type] !== false; });
				var keep = {}; visNodes.forEach(function (n) { keep[n.key] = true; });
				baseLinks = rawEdges.filter(function (e) { return keep[e.s] && keep[e.t]; })
					.map(function (e) { return { source: e.s, target: e.t, kind: e.kind }; });
				if (!opts.singles) { // hide zero-degree nodes (degree measured on the VISIBLE edge set); the focus stays
					var connected = {};
					baseLinks.forEach(function (l) { connected[l.source] = true; connected[l.target] = true; });
					if (focusId) connected['p' + focusId] = true;
					visNodes = visNodes.filter(function (n) { return connected[n.key]; });
				}
				cnt.textContent = (dt.total > (dt.nodes || []).length ? 'Showing ' + (dt.nodes || []).length + ' of ' + dt.total + ' (narrow with the switches) · ' : '')
					+ visNodes.length + ' nodes · ' + baseLinks.length + ' edges';
			}
			prep(data);

			// The LIVE sim sets — ghosts (archived neighbors of the selection) are
			// spliced in and out of these; update() re-joins the DOM to match.
			var simNodes = visNodes.slice();
			var simLinks = baseLinks.slice();

			var deg = {}, nbr = {};
			function endKey(x) { return x && x.key ? x.key : x; }
			function rebuildIndexes() {
				deg = {}; nbr = {};
				simLinks.forEach(function (l) {
					var sk = endKey(l.source), tk = endKey(l.target);
					deg[sk] = (deg[sk] || 0) + 1; deg[tk] = (deg[tk] || 0) + 1;
					(nbr[sk] = nbr[sk] || {})[tk] = 1;
					(nbr[tk] = nbr[tk] || {})[sk] = 1;
				});
			}
			function radius(n) { return Math.min(16, 5 + 2 * Math.sqrt(deg[n.key] || 0)); }
			// Node identity palette, read from the theme tokens at draw time (a
			// theme switch re-renders the graph). Hue FAMILIES are constant across
			// themes — todo blue-teal / journal green / project amber diamond (shape
			// = secondary encoding); --g-off = done/archived STATE (recessive on
			// purpose). Baseline set CVD-validated (dataviz skill, all-pairs).
			var rootCss = getComputedStyle(document.documentElement);
			function tok(n, fb) { var v = rootCss.getPropertyValue(n).trim(); return v || fb; }
			var COL = {
				project: tok('--g-project', '#fbbf24'), journal: tok('--g-journal', '#34d399'),
				todo: tok('--g-todo', '#6ea8fe'), off: tok('--g-off', '#4b5563')
			};
			function color(n) {
				if (n.type === 'project') return COL.project;
				if (n.type === 'journal') return COL.journal;
				return (n.done || n.archived) ? COL.off : COL.todo;
			}
			// Label priority for the zoom LOD budget: projects first, then degree;
			// journal-day DATE labels last (least informative when zoomed out).
			function rankLabels() {
				visNodes.slice().sort(function (a, b) {
					function score(n) { return (n.type === 'project' ? 1e6 : 0) - (n.type === 'journal' ? 1e6 : 0) - (n.step ? 2e6 : 0) + (deg[n.key] || 0); }
					return score(b) - score(a);
				}).forEach(function (n, i) { n.lrank = i; });
			}
			rankLabels();

			var svg = d3.select(pane).append('svg');
			// Arrowhead for hierarchy (tree) edges — points at the PARENT; the
			// tick shortens tree lines to the parent's rim so the tip shows.
			// userSpaceOnUse = sized in graph coords, so it zooms with the edges.
			svg.append('defs').append('marker')
				.attr('id', 'bp-g-arrow').attr('viewBox', '0 -4 8 8')
				.attr('refX', 7).attr('refY', 0)
				.attr('markerWidth', 8).attr('markerHeight', 8)
				.attr('orient', 'auto').attr('markerUnits', 'userSpaceOnUse')
				.append('path').attr('d', 'M0,-4L8,0L0,4').attr('class', 'bp-g-arrowhead');
			var g = svg.append('g');
			var linkG = g.append('g'), nodeG = g.append('g');
			var link = null, node = null, labels = null;
			var curK = 1, sel = null, hov = null;
			var shape = d3.symbol()
				.type(function (n) { return n.type === 'project' ? d3.symbolDiamond : d3.symbolCircle; })
				.size(function (n) { var r = radius(n); return (n.type === 'project' ? 2.4 : Math.PI) * r * r; });
			var drag = d3.drag()
				// Zoomed-out touch drags are almost always attempted pans — gate them.
				.filter(function (ev) { return !coarse || curK >= 0.8; })
				.on('start', function (ev, d) { if (!ev.active) sim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
				.on('drag', function (ev, d) { d.fx = ev.x; d.fy = ev.y; })
				.on('end', function (ev, d) { if (!ev.active) sim.alphaTarget(0); d.fx = null; d.fy = null; });
			var coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

			function lkey(l) { return endKey(l.source) + '>' + endKey(l.target) + ':' + l.kind; }
			// (Re)join DOM to the live sim sets — used at boot and on ghost changes.
			function update() {
				rebuildIndexes();
				link = linkG.selectAll('line').data(simLinks, lkey).join('line')
					.attr('class', function (l) { return 'bp-g-edge bp-g-' + l.kind + (l.ghost ? ' bp-g-ghostlink' : ''); })
					.attr('marker-end', function (l) { return l.kind === 'tree' ? 'url(#bp-g-arrow)' : null; });
				node = nodeG.selectAll('g').data(simNodes, function (n) { return n.key; }).join(
					function (enter) {
						var en = enter.append('g');
						en.append('circle').attr('class', 'bp-g-hit')
							.attr('r', function (n) { return Math.max(radius(n) + 8, 22); });
						en.append('path').attr('class', 'bp-g-dot').attr('d', shape).attr('fill', color);
						en.append('text')
							.text(function (n) { var t = n.title || ''; return t.length > 28 ? t.slice(0, 27) + '…' : t; })
							.attr('dx', function (n) { return radius(n) + 3; }).attr('dy', 4)
							.style('stroke-width', '3px');
						// a task's open steps (they are no nodes): a small count at the dot's upper right
						en.append('text').attr('class', 'bp-g-stepn');
						en.append('title').text(function (n) {
							return n.title + (n.archived ? ' (archived)' : '') + (n.steps ? ' · ' + n.steps + ' open step' + (n.steps === 1 ? '' : 's') : '')
								+ (n.chats ? ' · ' + n.chats + ' chat' + (n.chats === 1 ? '' : 's') : '');
						});
						en.call(drag).style('cursor', 'pointer')
							.on('click', function (ev, d) {
								if (ev.defaultPrevented) return; // that was a drag
								ev.stopPropagation();
								// Uniform select-first (owner ruling): first click/tap
								// selects + chip; a second on the same node navigates.
								if (sel === d) navTo(d); else setSel(d);
							})
							.on('mouseenter', function (ev, d) { if (!coarse) { hov = d; applyView(); } })
							.on('mouseleave', function () { if (!coarse) { hov = null; applyView(); } });
						return en;
					}
				).attr('class', function (n) { return 'bp-g-node' + (n.ghost ? ' bp-g-ghost' : '') + (n.step ? ' bp-g-step' : ''); });
				labels = node.select('text');
				node.select('.bp-g-stepn').text(function (n) { return n.steps > 0 ? (n.steps > 999 ? '999+' : String(n.steps)) : ''; })
					.attr('x', function (n) { return radius(n) * 0.55 + 1; }).attr('y', function (n) { return -radius(n) * 0.55 - 1; });
				sim.nodes(simNodes);
				sim.force('link').links(simLinks);
			}

			// Info chip: the selection's action target.
			var chip = el('div', 'bp-graph-chip'); chip.style.display = 'none';
			pane.appendChild(chip);
			function navTo(d) {
				if (d.type === 'project' && !d.folder) showView('project', d.id); // a connected repo; a task with a folder opens as a task
				else showView(d.type === 'journal' ? 'journal' : 'todo', d.id);
			}
			function showChip(d) {
				chip.innerHTML = '';
				chip.appendChild(el('span', 'chip-ic', d.type === 'project' ? '⚙' : (d.type === 'journal' ? '📅' : '•')));
				chip.appendChild(el('span', 'chip-t', (d.title || '') + (d.archived ? '  (archived)' : '')));
				var open = el('button', 'chip-open', 'open →');
				open.addEventListener('click', function () { navTo(d); });
				chip.appendChild(open);
				var x = el('button', 'chip-x', '✕'); x.title = 'Clear selection';
				x.addEventListener('click', function () { setSel(null); });
				chip.appendChild(x);
				chip.style.display = '';
			}

			// Selection: drives the chip, the focus dim, and the ghost reveal —
			// archived neighbors of the selected node materialize as dashed ghosts
			// even while the archived toggle is OFF (no more toggle round-trips
			// just to follow one edge into the archive).
			function setSel(d) {
				var changed = false;
				// drop previous ghosts (keep one that IS the new selection)
				simNodes = simNodes.filter(function (n) {
					if (n.ghost && n !== d) { n.ghost = false; return false; }
					return true;
				});
				var before = simLinks.length;
				simLinks = simLinks.filter(function (l) { return !l.ghost || endKey(l.source) === (d && d.key) || endKey(l.target) === (d && d.key); });
				changed = simLinks.length !== before;
				sel = d;
				if (d && !graphSw.finished) {
					rawEdges.forEach(function (e) {
						if (e.s !== d.key && e.t !== d.key) return;
						var o = allByKey[e.s === d.key ? e.t : e.s];
						if (!o || !o.archived || o === d) return;
						if (simNodes.indexOf(o) < 0) {
							o.ghost = true;
							o.x = d.x + (Math.random() - 0.5) * 40; o.y = d.y + (Math.random() - 0.5) * 40;
							o.vx = 0; o.vy = 0;
							simNodes.push(o);
							changed = true;
						}
						if (o.ghost) { simLinks.push({ source: d.key, target: o.key, kind: e.kind, ghost: true }); changed = true; }
					});
				}
				if (changed) { update(); sim.alpha(0.35).restart(); }
				if (d) showChip(d); else chip.style.display = 'none';
				applyView();
				if (graphSw.steps) stepsFor(d && !d.step && d.type !== 'journal' && String(d.key).charAt(0) === 'p' ? d.id : (d && d.step ? focusId : 0));
			}
			// Steps on: the selected task's steps become nodes around it (the server adds them: graph?steps=1&focus=<id>); another
			// selection swaps them, none removes them. The nodes already drawn keep their places.
			function stepsFor(fid) {
				if (fid === focusId) return;
				focusId = fid;
				api('GET', graphUrl(fid)).then(function (dt) {
					if (gen !== drawGen || focusId !== fid || !document.body.contains(pane)) return;
					var had = {}; simNodes.forEach(function (n) { had[n.key] = 1; });
					prep(dt);
					var at = allByKey['p' + fid] || { x: W / 2, y: H / 2 };
					visNodes.forEach(function (n) {
						if (had[n.key] || n.x != null) return;
						var a = Math.random() * 2 * Math.PI; n.x = at.x + 50 * Math.cos(a); n.y = at.y + 50 * Math.sin(a); n.vx = 0; n.vy = 0;
					});
					if (sel && !allByKey[sel.key]) { sel = null; chip.style.display = 'none'; }
					simNodes = visNodes.slice(); simLinks = baseLinks.slice();
					update(); rankLabels(); sim.alpha(0.4).restart(); applyView();
					pane.setAttribute('data-focus', String(fid));
				}).catch(function (e) { toast('Graph: ' + e.message, true); });
			}

			// ONE styling pass: LOD label budget, zoom-faded edges, focus dim.
			// Labels stay 1rem at every zoom (counter-scaled by 1/k).
			function labelOn(n, f) {
				if (f) return n.key === f.key || (!!(nbr[f.key] && nbr[f.key][n.key]) && (!n.step || f.step || curK >= 1.6)); // a selection's hundreds of steps: their labels when zoomed in
				if (n.ghost) return true;
				var frac = Math.max(0.06, Math.min(1, (curK - 0.3) / 1.5)); // ~6% far out → all by k≈1.8
				return n.lrank != null && n.lrank < Math.max(4, Math.round(visNodes.length * frac));
			}
			function hit(n) { return !!findQ && String(n.title || '').toLowerCase().indexOf(findQ) !== -1; } // the find box's match
			function applyView() {
				var f = sel || hov, fk = f && f.key, fn = f ? (nbr[fk] || {}) : null, q = !f && !!findQ, hk = {};
				if (!node) return;
				if (q) simNodes.forEach(function (n) { if (hit(n)) hk[n.key] = 1; });
				labels.style('font-size', (1 / curK) + 'rem')
					.style('stroke-width', (3 / curK) + 'px')
					.style('opacity', function (n) { return labelOn(n, f) || (findQ && hit(n)) ? 1 : 0; });
				node.classed('bp-g-dim', function (n) { return f ? (n.key !== fk && !fn[n.key]) : (q && !hk[n.key]); });
				link.style('opacity', function (l) {
					var base = l.kind === 'mention' ? Math.max(0, Math.min(1, (curK - 0.5) / 0.4))
						: l.kind === 'struct' ? Math.max(0.35, Math.min(1, curK)) : 1;
					if (f && endKey(l.source) !== fk && endKey(l.target) !== fk) base *= 0.08;
					else if (q && !hk[endKey(l.source)] && !hk[endKey(l.target)]) base *= 0.15;
					return base;
				});
			}
			gfx = { steps: function () { stepsFor(graphSw.steps && sel && !sel.step && sel.type !== 'journal' && String(sel.key).charAt(0) === 'p' ? sel.id : 0); },
				view: applyView, pick: function (qq) { // Enter in the find box: select the best match and pan to it
				var c = simNodes.filter(hit); if (!c.length) return;
				var best = c.filter(function (n) { return String(n.title || '').toLowerCase().indexOf(qq) === 0; })[0] || c[0];
				setSel(best);
				if (best.x != null) svg.transition().duration(300).call(zoom.translateTo, best.x, best.y);
			} };

			var zoom = d3.zoom().scaleExtent([0.15, 6]).on('zoom', function (ev) {
				curK = ev.transform.k;
				g.attr('transform', ev.transform);
				applyView();
			});
			svg.call(zoom);
			// Background click/tap clears (d3.zoom marks pans defaultPrevented).
			svg.on('click', function (ev) { if (!ev.defaultPrevented) setSel(null); });

			sim = d3.forceSimulation(simNodes)
				.force('link', d3.forceLink(simLinks).id(function (n) { return n.key; })
					.distance(function (l) { return (l.kind === 'struct' || l.kind === 'tree') ? 45 : (l.kind === 'mention' ? 95 : 70); })
					.strength(function (l) { return l.kind === 'mention' ? 0.15 : (l.kind === 'tree' ? 0.7 : 0.5); }))
				// Gentle x/y gravity + capped repulsion: even whitespace, crisp clusters.
				.force('charge', d3.forceManyBody().strength(-140).distanceMax(260))
				.force('x', d3.forceX(W / 2).strength(0.07))
				.force('y', d3.forceY(H / 2).strength(0.07))
				.force('collide', d3.forceCollide().radius(function (n) { return radius(n) + 6; }))
				.on('tick', tick);
			// Tree edges stop at the parent's rim (+3) so the arrowhead is visible
			// instead of buried under the node.
			function treeEnd(l) {
				if (l.kind !== 'tree') return l.target;
				var dx = l.target.x - l.source.x, dy = l.target.y - l.source.y;
				var len = Math.sqrt(dx * dx + dy * dy);
				if (len < 1) return l.target;
				var cut = Math.min(len, radius(l.target) + 3);
				return { x: l.target.x - dx / len * cut, y: l.target.y - dy / len * cut };
			}
			function tick() {
				if (!link) return;
				link.attr('x1', function (l) { return l.source.x; }).attr('y1', function (l) { return l.source.y; })
					.attr('x2', function (l) { return treeEnd(l).x; }).attr('y2', function (l) { return treeEnd(l).y; });
				node.attr('transform', function (n) { return 'translate(' + n.x + ',' + n.y + ')'; });
			}
			update();
			// Mostly settle BEFORE first paint so the initial auto-fit is accurate.
			for (var i = 0; i < 150; i++) sim.tick();
			tick();
			function fit() {
				if (!simNodes.length) return;
				var x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
				simNodes.forEach(function (n) {
					x0 = Math.min(x0, n.x); x1 = Math.max(x1, n.x);
					y0 = Math.min(y0, n.y); y1 = Math.max(y1, n.y);
				});
				var pad = 40;
				var k = Math.max(0.15, Math.min(2, Math.min(W / (x1 - x0 + 2 * pad), H / (y1 - y0 + 2 * pad))));
				var t = d3.zoomIdentity.translate(W / 2 - k * (x0 + x1) / 2, H / 2 - k * (y0 + y1) / 2).scale(k);
				svg.transition().duration(350).call(zoom.transform, t);
			}
			fitBtn.onclick = fit; // rebind to THIS draw's zoom + node set
			fit();
			applyView();
			// first-draw timing (the e2e reads it): the route's answer, and the whole draw up to the first fit
			pane.setAttribute('data-fetch-ms', String(Math.round(tData - t0)));
			pane.setAttribute('data-draw-ms', String(Math.round(performance.now() - t0)));
		}).catch(function (e) {
			loaded();
			pane.innerHTML = '';
			pane.appendChild(el('div', 'bp-empty', 'Graph failed: ' + e.message));
		});
	}
	draw();
}
