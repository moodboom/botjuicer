// The fixed extension -> Content-Type map for the Files panel's inline preview (GET projects/file?inline=1). The type NEVER comes from
// the file's content or the client. html / htm / xml and every other text type are served as text/plain, so the browser never renders
// them; svg is the one active format and only goes out as image/svg+xml together with the CSP sandbox header (see projects.js).
const IMAGE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml' };
const MEDIA = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac' };
const TEXT = new Set(('md txt log json yaml yml toml ini conf csv tsv js mjs cjs ts tsx jsx py sh bash zsh rb go rs c h cpp hpp java kt swift php sql html htm css scss xml tf env.example').split(' '));
const TEXT_NAMES = new Set(['dockerfile', 'makefile']);
export const PREVIEW_TEXT = 'text/plain; charset=utf-8';

// 'png', 'env.example', '' for a name with no extension (README, Dockerfile, .gitignore: a leading dot alone is not an extension).
export function extOf(name) {
  const n = String(name || '').toLowerCase();
  if (n.endsWith('.env.example')) return 'env.example';
  const i = n.lastIndexOf('.');
  return i > 0 ? n.slice(i + 1) : '';
}
// -> the Content-Type to serve, or null when the file is not previewable (a known binary format, or an unknown extension).
// A name with no extension is served as text/plain: harmless (nosniff + sandbox), and the SPA only shows it after its own text check.
export function previewType(name) {
  const e = extOf(name);
  if (IMAGE[e]) return IMAGE[e];
  if (MEDIA[e]) return MEDIA[e];
  if (TEXT.has(e) || e === '') return PREVIEW_TEXT;
  return TEXT_NAMES.has(String(name).toLowerCase()) ? PREVIEW_TEXT : null;
}
export const PREVIEW_MAX = 10 * 1024 * 1024; // the route's own download limit (mam-ops FILE_MAX)
