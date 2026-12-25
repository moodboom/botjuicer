import { BP, api, deferLoading, el, toast } from './core.js';
import { bpConfirm, bpOverflow, bpPrompt } from './ui.js';
import { dropProjectRecent, loadProjects } from './data.js';
import { showView } from './nav.js';
import { humanOfLeaf, showNewTodo } from './taskview.js';
import { showProjectSettings } from './project-settings.js';
// ---- right page: manage projects ----------------
var pmGroups = []; // last-loaded folders, for the move picker
// the palette (muted Tailwind-400) — one color per subfolder, cycled;
// projects share their folder's color.
var PM_PALETTE = ['#f87171', '#fb923c', '#fbbf24', '#4ade80', '#2dd4bf', '#38bdf8', '#818cf8', '#c084fc', '#f472b6', '#a3e635', '#22d3ee', '#e879f9'];
// Remembered collapsed folders (by full_path) in the manage-projects tree.
function pmColLoad() { try { return new Set(JSON.parse(localStorage.getItem('bp_pm_collapsed') || '[]')); } catch (e) { return new Set(); } }
function pmColSave(set) { try { localStorage.setItem('bp_pm_collapsed', JSON.stringify(Array.from(set))); } catch (e) {} }
export function renderManageProjects(box) {
	box.innerHTML = '';
	var head = el('div', 'bp-head');
	head.appendChild(el('h2', 'bp-ovf-keep', 'Manage projects'));
	var right = el('div', 'bp-head-right bp-ovf-group');
	var addTop = el('button', 'bp-ask-btn', '+ project'); addTop.type = 'button';
	addTop.title = 'Create a project (or clone one) at the top level'; addTop.addEventListener('click', function () { showNewTodo('', { folder: true }); });
	right.appendChild(addTop);
	head.appendChild(right);
	bpOverflow(head);
	box.appendChild(head);
	var treeBox = el('div', 'pm-tree'); treeBox.id = 'pm-tree';
	box.appendChild(treeBox);
	var loaded = deferLoading(treeBox);
	pmLoad().then(loaded, loaded);
}
export function pmLoad() {
	return api('GET', BP + 'projects/tree').then(function (t) {
		var box = document.getElementById('pm-tree'); if (!box) return;
		box.innerHTML = '';
		var groups = t.groups || [], projects = t.projects || [];
		pmGroups = (t.github_owners || []).map(function (o) { return { id: o.id, path: o.path, full_path: o.path }; }); // the Move picker's GitHub destinations
		var byParent = {}, projByNs = {}, known = {};
		groups.forEach(function (g) { (byParent[g.parent_id] = byParent[g.parent_id] || []).push(g); known[g.id] = 1; });
		projects.forEach(function (p) { (projByNs[p.namespace_id] = projByNs[p.namespace_id] || []).push(p); });
		// sort siblings by path so the per-subfolder coloring is stable
		Object.keys(byParent).forEach(function (k) { byParent[k].sort(function (a, b) { return a.full_path.localeCompare(b.full_path); }); });
		Object.keys(projByNs).forEach(function (k) { projByNs[k].sort(function (a, b) { return a.path.localeCompare(b.path); }); });
		var colorIdx = 0; // advances once per subfolder, in DFS order
		var pmCol = pmColLoad();
		function groupNode(g, depth) {
			var color = PM_PALETTE[colorIdx++ % PM_PALETTE.length];
			var collapsed = pmCol.has(g.full_path);
			var wrap = el('div', 'pm-children');
			var node = el('div', 'pm-node pm-group'); node.style.paddingLeft = (depth * 16 + 6) + 'px';
			var caret = el('button', 'pm-caret', collapsed ? '▸' : '▾'); caret.title = 'Collapse / expand'; node.appendChild(caret);
			node.appendChild(el('span', 'pm-ico', '📁'));
			var gnm = el('span', 'pm-name pm-folder', g.path); gnm.style.color = color; node.appendChild(gnm);
			var acts = el('span', 'pm-acts');
			var addP = el('button', 'pm-act', '+project'); addP.title = 'Create or clone a project under this one';
			addP.addEventListener('click', function () { showNewTodo('', { folder: true, parent: g.task || 0, parentTitle: g.task_title || '' }); });
			acts.appendChild(addP);
			node.appendChild(acts);
			wrap.appendChild(node);
			var kids = el('div', 'pm-kids'); if (collapsed) { kids.style.display = 'none'; }
			(byParent[g.id] || []).forEach(function (cg) { kids.appendChild(groupNode(cg, depth + 1)); });
			(projByNs[g.id] || []).forEach(function (p) { kids.appendChild(projectNode(p, depth + 1, color)); });
			wrap.appendChild(kids);
			function toggle() {
				if (pmCol.has(g.full_path)) { pmCol.delete(g.full_path); kids.style.display = ''; caret.textContent = '▾'; }
				else { pmCol.add(g.full_path); kids.style.display = 'none'; caret.textContent = '▸'; }
				pmColSave(pmCol);
			}
			caret.addEventListener('click', toggle); gnm.addEventListener('click', toggle);
			return wrap;
		}
		function projectNode(p, depth, color) {
			var node = el('div', 'pm-node pm-project' + (p.archived ? ' archived' : '')); node.style.paddingLeft = (depth * 16 + 6) + 'px';
			node.appendChild(el('span', 'pm-caret-spacer')); // align leaf icons under folder icons
			node.appendChild(el('span', 'pm-ico', '📦'));
			var pnm = el('span', 'pm-name pm-link', (p.name || p.path) + (p.archived ? ' · archived' : '')); if (color && !p.archived) { pnm.style.color = color; }
			pnm.title = 'Open project'; pnm.addEventListener('click', function () { showView('project', p.id); });
			node.appendChild(pnm);
			if (p.path && p.name && p.path.toLowerCase() !== String(p.name).toLowerCase()) node.appendChild(el('span', 'pm-sub', p.path)); // the folder: secondary (owner 2026-12-22)
			var acts = el('span', 'pm-acts');
			// ⚙ = the project's settings (context, clone remote, display name) - every project has them, keyed by path.
			var gear = el('button', 'pm-act', '⚙'); gear.title = 'Project settings'; gear.addEventListener('click', function () { showProjectSettings({ path: p.full_path, name: p.name }, function () { pmLoad(); }); }); acts.appendChild(gear);
			if (p.local) { // a registry-only project (not a GitHub repo): no GitHub operations
				var rm = el('button', 'pm-act danger', 'remove'); rm.title = 'Remove from your project list (the folder in your workspace is not touched)';
				rm.addEventListener('click', function () {
					bpConfirm('Remove ' + (p.name || p.full_path) + ' from your project list? Its clone and settings file in your workspace stay; the saved context and remote are forgotten.', { okLabel: 'Remove', danger: true }).then(function (ok) {
						if (!ok) return;
						api('DELETE', BP + 'projects/registry?project=' + encodeURIComponent(p.full_path)).then(function () { toast('removed'); dropProjectRecent(p.full_path); pmLoad(); loadProjects(); }).catch(function (e) { toast(e.message, true); });
					});
				});
				acts.appendChild(rm);
			} else {
				var open = el('a', 'pm-act', 'open ↗'); open.href = p.web_url; open.target = '_blank'; acts.appendChild(open);
				var ren = el('button', 'pm-act', 'rename'); ren.addEventListener('click', function () { pmRename(p); }); acts.appendChild(ren);
				var mv = el('button', 'pm-act', 'move'); mv.addEventListener('click', function () { pmMove(p); }); acts.appendChild(mv);
				var arc = el('button', 'pm-act', p.archived ? 'unarchive' : 'archive'); arc.addEventListener('click', function () { pmArchive(p); }); acts.appendChild(arc);
				var del = el('a', 'pm-act danger', '🗑'); del.title = 'Delete on GitHub (we never ask for delete permission)'; del.href = p.web_url + '/settings#danger-zone'; del.target = '_blank'; del.rel = 'noopener'; acts.appendChild(del);
			}
			node.appendChild(acts);
			return node;
		}
		(byParent[0] || []).forEach(function (g) { box.appendChild(groupNode(g, 0)); });
		projects.forEach(function (p) { if (!known[p.namespace_id]) box.appendChild(projectNode(p, 0)); });
		if (!box.children.length) box.appendChild(el('div', 'bp-empty', 'No projects yet. Use + project to create or clone one.'));
		// GitHub repositories that are not projects yet: a collapsed section at the bottom (only when connected and there are any).
		var gr = t.github === false ? [] : (t.github_repos || []);
		if (gr.length) {
			var sec = el('div', 'pm-gh'), shead = el('button', 'pm-gh-head'), list = el('div', 'pm-gh-list'), openGh = false;
			shead.type = 'button';
			function paintGh() { shead.textContent = (openGh ? '▾ ' : '▸ ') + 'On GitHub, not in your workspace (' + gr.length + ')'; list.style.display = openGh ? '' : 'none'; }
			shead.addEventListener('click', function () { openGh = !openGh; paintGh(); });
			gr.forEach(function (r) {
				var node = el('div', 'pm-node pm-project' + (r.archived ? ' archived' : ''));
				node.appendChild(el('span', 'pm-ico', '📦'));
				node.appendChild(el('span', 'pm-name', r.full_path + (r.archived ? ' · archived' : '')));
				var acts = el('span', 'pm-acts');
				var open = el('a', 'pm-act', 'open ↗'); open.href = r.web_url; open.target = '_blank'; open.rel = 'noopener'; acts.appendChild(open);
				var add = el('button', 'pm-act', 'add'); add.title = 'Clone this repository into your workspace';
				add.addEventListener('click', function () { showNewTodo('', { clone: true, cloneUrl: r.clone_url, defaultName: humanOfLeaf(r.name) }); });
				acts.appendChild(add); node.appendChild(acts); list.appendChild(node);
			});
			paintGh(); sec.appendChild(shead); sec.appendChild(list); box.appendChild(sec);
		}
	}).catch(function (e) {
		var box = document.getElementById('pm-tree'); if (box) { box.innerHTML = ''; box.appendChild(el('div', 'bp-empty', 'Could not load: ' + e.message)); }
	});
}
function pmRename(p) {
	bpPrompt('Rename project:', p.title || p.name, { title: 'Rename project' }).then(function (name) {
	if (name == null) return; name = name.trim(); if (!name || name === (p.title || p.name)) return;
	api('POST', BP + 'projects/' + p.id + '/edit', { name: name }).then(function () { toast('renamed'); pmLoad(); loadProjects(); }).catch(function (e) { toast(e.message, true); });
	});
}
function pmArchive(p) {
	api('POST', BP + 'projects/' + p.id + '/edit', { archived: !p.archived }).then(function () { toast(p.archived ? 'unarchived' : 'archived'); pmLoad(); loadProjects(); }).catch(function (e) { toast(e.message, true); });
}
function pmMove(p) {
	if (!pmGroups.length) { toast('no folders loaded', true); return; }
	var list = pmGroups.map(function (g, i) { return (i + 1) + ') ' + g.full_path; }).join('\n');
	bpPrompt('Move "' + (p.name || p.full_path) + '" to which owner?\n\n' + list + '\n\nEnter number:', '', { title: 'Move project' }).then(function (sel) {
	if (!sel) return;
	var idx = parseInt(sel, 10) - 1;
	if (isNaN(idx) || idx < 0 || idx >= pmGroups.length) { toast('invalid selection', true); return; }
	var dest = pmGroups[idx];
	bpConfirm('Move "' + (p.name || p.full_path) + '" to "' + dest.full_path + '"?', { okLabel: 'Move' }).then(function (ok) {
	if (!ok) return;
	toast('transferring the repository on GitHub…');
	api('POST', BP + 'projects/' + p.id + '/transfer', { namespace_id: dest.id })
		.then(function (r) { toast('moved ' + (p.name || r.full_path) + ' to ' + dest.full_path); pmLoad(); loadProjects(); })
		.catch(function (e) { toast(e.message, true); });
	});
	});
}
