// runtime/copy.js: the three helper containers that MOVE a member's home from one workspace host to another (lib/move.js;
// docs/design/autoscale.md "Moving a member"). Shared by the runtime, which sends these bodies, and the docker proxy, which builds
// the same body from its OWN settings and admits nothing else (server/dockerproxy.js): so neither side can drift from the other.
//   moveout   reads the home: a tar of it on stdout                      (home mounted READ-ONLY)
//   movesum   reads the home: one line of counts and two digests          (home mounted READ-ONLY)
//   movein    writes the home: unpacks the tar it gets on stdin           (home mounted read-write, and it must be empty)
// Each is the base sandbox image as the image's own user (uid 1000: the owner of every file in a home, on a host that shifts ids too,
// because the helper is in the same user namespace as a workspace), with NO capability, NO network, a read-only root file system, the
// member's own home directory as its only mount, and a fixed command. It is the member's workspace with everything taken away: it can
// read or write nothing the member could not, make no device file, and own no file as anybody else. Homes mode only (a directory per
// member under MAM_SANDBOX_HOMES): a named volume cannot be removed through the proxy, so a copy of one could never be cleaned up.
export const KINDS = ['moveout', 'movein', 'movesum'];
const HOME = '/home/mam';
const TMP = { '/tmp': 'rw,noexec,nosuid,nodev,size=512m' };
const MEM = 1024 ** 3;

// The tar: POSIX format (long names, sizes past 8 GB, times to the nanosecond), numeric ids, holes kept as holes (a sparse file
// travels as its data only), the member's own extended attributes, nothing of another file system. Access and change times are
// left out: they are not the member's data and would differ on every read.
const OUT = `set -euo pipefail; cd ${HOME}; exec tar --create --file=- --format=posix --numeric-owner --one-file-system --sparse `
  + `--xattrs --xattrs-include='user.*' --pax-option=delete=atime,delete=ctime .`;
// Unpack into an EMPTY home only. tar refuses a member name with '..' and strips a leading '/' by itself, and puts a symbolic link
// that points out of the tree in place only after everything else (so nothing is ever written THROUGH one); as uid 1000 without a
// capability it cannot make a device file or give a file to another owner whatever the archive says.
const IN = `set -euo pipefail; cd ${HOME}; if [ -n "$(ls -A)" ]; then echo 'the target home is not empty' >&2; exit 3; fi; `
  + `exec tar --extract --file=- --numeric-owner --preserve-permissions --no-same-owner --xattrs --xattrs-include='user.*'`;
// What is in a home, in one line: entries (sockets left out: tar does not carry them), regular files, their bytes, a digest of the
// sorted listing (kind, mode, owner, group, and for a file its size and time of change, for a link its target) and a digest of every
// file's content. Two homes with the same line hold the same files.
const SUM = `set -euo pipefail; export LC_ALL=C; cd ${HOME}; `
  + `entries=$(find . ! -type s -printf x | wc -c); files=$(find . -type f -printf x | wc -c); `
  + `bytes=$(find . -type f -printf '%s\\n' | awk '{ s += $1 } END { printf "%.0f", s }'); `
  + `tree=$({ find . -type f -printf 'f %m %U %G %s %T@ %p\\0'; find . ! -type f ! -type s -printf '%y %m %U %G %p\\0%l\\0'; } | sort -z -S 64M -T /tmp | sha256sum | cut -c1-64); `
  + `data=$(find . -type f -print0 | sort -z -S 64M -T /tmp | xargs -0 -r sha256sum | sha256sum | cut -c1-64); `
  + `echo "entries=$entries files=$files bytes=$bytes tree=$tree data=$data"`;
export const SCRIPTS = { moveout: OUT, movein: IN, movesum: SUM };

export const helperName = (prefix, kind, uid) => `${prefix}-${kind}-u${Number(uid)}`;

// The container-create body of one helper. `homes` = the homes directory of the host (MAM_SANDBOX_HOMES, no trailing slash).
export function helperBody(kind, { prefix, image, homes, uid }) {
  const write = kind === 'movein', stream = kind !== 'movesum';
  return {
    Image: image, User: '1000:1000', Entrypoint: ['bash', '-c'], Cmd: [SCRIPTS[kind]], Tty: false, WorkingDir: '/',
    AttachStdin: write, AttachStdout: true, AttachStderr: true, OpenStdin: write, StdinOnce: write,
    Labels: { 'mam.stack': prefix, 'mam.role': 'move' },
    HostConfig: {
      Mounts: [{ Type: 'bind', Source: `${homes}/${prefix}-u${Number(uid)}`, Target: HOME, ReadOnly: !write }],
      CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'], NetworkMode: 'none', ReadonlyRootfs: true, Tmpfs: TMP,
      Memory: MEM, MemorySwap: MEM, PidsLimit: 64,
      // the tar is BINARY and as large as the home: it must never be written to the host's container log. Only the digest line is logged.
      LogConfig: stream ? { Type: 'none' } : { Type: 'json-file', Config: { 'max-size': '1m', 'max-file': '1' } },
    },
  };
}
// The one attach call each streaming helper gets: the exact query, nothing else.
export const ATTACH = { moveout: 'stream=1&stdout=1&stderr=1', movein: 'stream=1&stdin=1&stdout=1&stderr=1' };

// Docker's stream of a container without a terminal is FRAMED: 8 bytes (kind: 1 = stdout, 2 = stderr; three zeros; the length, 4 bytes
// big-endian) and then that many bytes. demux() -> a function fed with chunks that calls out(buf) / err(buf) with the payloads.
export function demux(out, err) {
  let head = Buffer.alloc(0), kind = 0, left = 0;
  return (chunk) => {
    let c = chunk;
    while (c.length) {
      if (left === 0) {
        const need = 8 - head.length;
        head = Buffer.concat([head, c.subarray(0, need)]);
        c = c.subarray(need);
        if (head.length < 8) return;
        kind = head[0]; left = head.readUInt32BE(4); head = Buffer.alloc(0);
        continue;
      }
      const part = c.subarray(0, left);
      left -= part.length; c = c.subarray(part.length);
      (kind === 2 ? err : out)(part);
    }
  };
}
// The digest line of movesum -> {entries, files, bytes, tree, data} or null.
export function parseSum(text) {
  const m = /entries=(\d+) files=(\d+) bytes=(\d+) tree=([0-9a-f]{64}) data=([0-9a-f]{64})/.exec(String(text));
  return m ? { entries: Number(m[1]), files: Number(m[2]), bytes: Number(m[3]), tree: m[4], data: m[5] } : null;
}
// What the reader (tar) wrote on stderr -> the entries it could not read for want of permission, in the order it met them. A home
// with such an entry (mode 000, say) is not copied: the helper is the member's own user and is given nothing more to read it with.
export function unreadable(text) {
  const out = [];
  for (const m of String(text).matchAll(/^tar: (.+?): (?:Warning: )?(?:Cannot [a-z]+|Read error[^:\n]*): Permission denied\s*$/gm)) out.push(m[1]);
  return out;
}
export const sameSum = (a, b) => !!a && !!b && ['entries', 'files', 'bytes', 'tree', 'data'].every((k) => a[k] === b[k]);
