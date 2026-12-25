import { BOOT, BP, api, toast } from './core.js';
function downscaleImage(file) {
	var MAX = 1568; // Claude vision's optimal long edge — keeps uploads small too
	return new Promise(function (res, rej) {
		var url = URL.createObjectURL(file);
		var img = new Image();
		img.onload = function () {
			var w = img.naturalWidth, h = img.naturalHeight;
			var sc = Math.min(1, MAX / Math.max(w, h));
			var c = document.createElement('canvas');
			c.width = Math.max(1, Math.round(w * sc)); c.height = Math.max(1, Math.round(h * sc));
			c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
			URL.revokeObjectURL(url);
			// JPEG: photos compress well; the data URL prefix is stripped to bare base64
			var b64 = c.toDataURL('image/jpeg', 0.85).split(',')[1] || '';
			b64 ? res(b64) : rej(new Error('could not encode image'));
		};
		img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('not a readable image')); };
		img.src = url;
	});
}
// Downscale + upload; resolves to the remote path. With `project` (a project terminal) the file lands in <project>/upload/ and
// shows in the Files panel (owner 2026-12-01); without one (the todo chat) in the host's temporary ~/.claw-uploads.
function uploadImage(host, file, project) {
	toast('uploading image…');
	return downscaleImage(file).then(function (b64) {
		var name = 'img-' + Date.now() + '.jpg';
		return api('POST', BP + 'claw/upload', { host: host, name: name, data: b64, project: project || undefined });
	}).then(function (r) { return r.path; });
}
// An attached file (📎), an image file included: uploaded as-is under its own name (sanitized, time-prefixed); the session reads it by
// path. Only a PASTED image goes through uploadImage (owner 2026-12-23: an attached image file keeps its own bytes and name).
// Sent in chunks (one request each, appended in the sandbox at `offset`), so the size limit is the member's plan (BOOT.attachMax
// bytes, the tier's `attach`; 0 = no limit), not what one request can carry (claw.js UPLOAD_MAX = 8 MiB of base64).
var ATTACH_CHUNK = 4 * 1024 * 1024;
export function uploadRefusal(file) { // why uploadFile would refuse this file before sending anything ('' = it would not)
	var max = Number(BOOT.attachMax) || 0;
	if (max && file.size > max) return 'the file is larger than the ' + Math.round(max / 1048576) + ' MB your plan can attach';
	if (!file.size) return 'the file is empty';
	return '';
}
export function uploadFile(host, file, project) {
	var no = uploadRefusal(file); if (no) return Promise.reject(new Error(no));
	var name = Date.now() + '-' + (String(file.name || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '').slice(-80) || 'file');
	var chunks = Math.ceil(file.size / ATTACH_CHUNK), shown = -1;
	function readChunk(offset) {
		return new Promise(function (res, rej) {
			var fr = new FileReader();
			fr.onload = function () { var b64 = String(fr.result || '').split(',')[1] || ''; b64 ? res(b64) : rej(new Error('could not read the file')); };
			fr.onerror = function () { rej(new Error('could not read the file')); };
			fr.readAsDataURL(file.slice(offset, offset + ATTACH_CHUNK));
		});
	}
	function send(offset, path) {
		if (offset >= file.size) return Promise.resolve(path);
		var q = Math.floor(offset / file.size * 4); // one toast at the start, then one per quarter: a 100 MB file is 25 requests
		if (q !== shown) { shown = q; toast('uploading ' + file.name + (chunks > 1 ? ' ' + q * 25 + '%' : '') + '…'); }
		return readChunk(offset).then(function (b64) {
			return api('POST', BP + 'claw/upload', { host: host, name: name, data: b64, offset: offset, project: project || undefined });
		}).then(function (r) { return send(offset + ATTACH_CHUNK, r.path); });
	}
	return send(0, '');
}
