// files-pure.js: the pure helpers of the Files panel and its inline preview (pvKind, pvLooksText, the ft* path, filter, sort and tile
// helpers, their limits). A pure module (dev/spa-split/manifest.json "pure"): it imports nothing and touches no browser object, so
// node imports it as it is (test/lib/preview.test.js).
// What a clicked file row may show inline: 'image' | 'video' | 'audio' | 'text' | 'sniff' (no extension: shown only when its first
// bytes are text) | '' (anything else: the row downloads, as before). html / xml are TEXT (never rendered); svg is an image (<img> runs no script).
export var PV_IMAGE = 'png jpg jpeg gif webp bmp ico avif svg'.split(' '), PV_VIDEO = 'mp4 webm mov m4v ogv'.split(' '), PV_AUDIO = 'mp3 m4a wav ogg flac'.split(' ');
export var PV_TEXT = ('md txt log json yaml yml toml ini conf csv tsv js mjs cjs ts tsx jsx py sh bash zsh rb go rs c h cpp hpp java kt swift php sql html htm css scss xml tf env.example').split(' ');
export var PV_TEXT_MAX = 512 * 1024; // text: the first 512 KB
export var PV_BLOB_MAX = 10 * 1024 * 1024; // images and media are held whole as a blob: the route's own download limit (10 MB), below the 25 MB image / 100 MB media ceilings
export var PV_SNIFF = 4096;
export function pvExt(name) {
	var n = String(name || '').toLowerCase();
	if (/\.env\.example$/.test(n)) return 'env.example';
	var i = n.lastIndexOf('.'); return i > 0 ? n.slice(i + 1) : '';
}
export function pvKind(name) {
	var e = pvExt(name), n = String(name || '').toLowerCase();
	if (PV_IMAGE.indexOf(e) >= 0) return 'image';
	if (PV_VIDEO.indexOf(e) >= 0) return 'video';
	if (PV_AUDIO.indexOf(e) >= 0) return 'audio';
	if (PV_TEXT.indexOf(e) >= 0) return 'text';
	if (e) return '';
	return (n === 'dockerfile' || n === 'makefile' || n.charAt(0) === '.') ? 'text' : 'sniff';
}
// Text check for a file with no extension: no NUL byte and valid UTF-8 (a multibyte character cut by the 4 KB read is forgiven).
export function pvLooksText(u8) {
	for (var i = 0; i < u8.length; i++) if (u8[i] === 0) return false;
	for (var cut = 0; cut <= 3 && cut <= u8.length; cut++) {
		try { new TextDecoder('utf-8', { fatal: true }).decode(u8.subarray(0, u8.length - cut)); return true; } catch (e) { /* try one byte less */ }
	}
	return false;
}
// The file tree's name helpers: a link file is `<name>.url` and shows as <name>; paths are relative with `/`, the root is ''.
export function ftLinkName(nm) { return nm.replace(/\.url$/i, ''); }
export function ftDir(rel) { var i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); }
export function ftBase(rel) { return rel.slice(rel.lastIndexOf('/') + 1); }
export function ftJoin(dir, nm) { return dir ? dir + '/' + nm : nm; }
export function ftNameOk(nm) { return !!nm && nm === nm.trim() && nm !== '.' && nm !== '..' && nm.indexOf('/') < 0 && nm.indexOf('\\') < 0 && nm.indexOf('\0') < 0; }
export function ftHref(u) { return /^https?:\/\//i.test(u || '') ? u : ''; } // only http(s) becomes an href
export function ftDropOk(rel, isDir, target) { // may `rel` move into folder `target`? not into where it is, nor a folder into itself / its own subtree
	if (ftDir(rel) === target) return false;
	return !(isDir && (target === rel || target.indexOf(rel + '/') === 0));
}
export function ftDirPath(s) { // a typed folder path -> clean relative path, or null when it is not one ('' = the project root)
	var segs = String(s || '').trim().replace(/\\/g, '/').split('/').filter(function (x) { return x !== ''; });
	for (var i = 0; i < segs.length; i++) if (!ftNameOk(segs[i])) return null;
	return segs.join('/');
}
// Files filter + tile view (owner 2026-12-06). A filter matches the file's FULL relative path (a link row also its shown name),
// case-insensitive, substring; empty = everything.
export function ftFilterMatch(path, shownName, text) {
	var q = String(text || '').trim().toLowerCase(); if (!q) return true;
	return String(path).toLowerCase().indexOf(q) >= 0 || (shownName != null && String(shownName).toLowerCase().indexOf(q) >= 0);
}
// The tree's own order (folders before files at every level, then case-insensitive by name): -1 / 0 / 1 for two paths.
export function ftTreeCmp(a, b) {
	var x = a.split('/'), y = b.split('/'), i = 0;
	while (i < x.length && i < y.length) {
		if (x[i] !== y[i]) {
			var xd = i < x.length - 1, yd = i < y.length - 1;
			if (xd !== yd) return xd ? -1 : 1;
			var l = x[i].toLowerCase(), r = y[i].toLowerCase();
			return l < r ? -1 : l > r ? 1 : x[i] < y[i] ? -1 : 1;
		}
		i++;
	}
	return x.length - y.length;
}
// The tiles: [{path, kind, size}] for every file that has a preview by its NAME (image video audio text; a no-extension file of unknown
// kind is left out, never sniffed here) and passes the filter. Links are left out. Newest first by `mtimes` ({path: seconds}) when
// the server gave any (a file with no time goes last, in tree order), else tree order. `sizes` = {path: bytes}, size -1 = unknown.
export function ftTileList(files, sizes, mtimes, links, text, kinds) { // kinds = the allowed kinds (array), null = all
	var out = [], hasT = !!mtimes && Object.keys(mtimes).length > 0;
	(files || []).forEach(function (p) {
		if (links && Object.prototype.hasOwnProperty.call(links, p)) return;
		var k = pvKind(p.slice(p.lastIndexOf('/') + 1));
		if (k !== 'image' && k !== 'video' && k !== 'audio' && k !== 'text') return;
		if (kinds && kinds.indexOf(k) < 0) return;
		if (!ftFilterMatch(p, null, text)) return;
		out.push({ path: p, kind: k, size: sizes && typeof sizes[p] === 'number' ? sizes[p] : -1 });
	});
	out.sort(function (a, b) {
		if (hasT) {
			var ta = mtimes[a.path], tb = mtimes[b.path], ha = typeof ta === 'number', hb = typeof tb === 'number';
			if (ha !== hb) return ha ? -1 : 1;
			if (ha && ta !== tb) return tb - ta;
		}
		return ftTreeCmp(a.path, b.path);
	});
	return out;
}
// How many tile candidates of each kind {image, text, video, audio} match the text filter (the type checkboxes' counts).
export function ftKindCounts(files, links, text) {
	var c = { image: 0, text: 0, video: 0, audio: 0 };
	(files || []).forEach(function (p) {
		if (links && Object.prototype.hasOwnProperty.call(links, p)) return;
		var k = pvKind(p.slice(p.lastIndexOf('/') + 1));
		if (c[k] !== undefined && ftFilterMatch(p, null, text)) c[k]++;
	});
	return c;
}
export var FT_TILE_BATCH = 20, FT_THUMB_IMG_MAX = 3 * 1024 * 1024, FT_THUMB_TEXT = 2048, FT_THUMB_PAR = 4; // tiles per batch; image thumbs only up to 3 MB; text thumbs read 2 KB; at most 4 thumb requests at once
