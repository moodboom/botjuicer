// Network shares in a sandbox (the file-server shares of a LAN install). MAM_SANDBOX_SHARES is a comma list of share names.
// Each name is a docker volume `<prefix>-share-<name>` that the OPERATOR created on the docker host (for a NAS: a volume of the local
// driver with type=cifs, so the docker daemon mounts it and the sandbox needs no capability and no password), mounted at /mnt/<name>
// in the sandbox of every member with the `shares` permission. Read-only or read-write is the volume's own option. Unset = none.
// One parser for the app (runtime/docker.js builds the mounts) and the docker proxy (which lets exactly these through).
export const shareNames = (e = process.env) => [...new Set(String(e.MAM_SANDBOX_SHARES || '').split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9][a-z0-9_-]{0,30}$/.test(s)))];
export const shareMount = (prefix, name) => ({ Type: 'volume', Source: `${prefix}-share-${name}`, Target: `/mnt/${name}` });
