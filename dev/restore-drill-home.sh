#!/usr/bin/env bash
# dev/restore-drill-home.sh — the homes half of the restore drill, run ON the host a SCRATCH volume (made from a mam-homes snapshot) is
# attached to: dev/aws-host-sh.sh app <a copy of this file with VOL=vol-... set on its first line>. Mounts it READ-ONLY at /mnt/mam-drill
# (XFS: nouuid, norecovery, so a copy of the live volume never clashes and is never written), prints per member home: size, file count,
# newest file time and the newest commit date of each project repo (names and dates only, no file content), then unmounts.
# Detaching and deleting the scratch volume is done from outside (aws ec2 detach-volume / delete-volume).
set -u
VOL="${VOL:?set VOL=vol-...}"
dev="$(ls -l /dev/disk/by-id/ 2>/dev/null | awk -v s="nvme-Amazon_Elastic_Block_Store_${VOL/-/}" '$9==s{print $11}' | head -1)"
dev="/dev/${dev##*/}"
[ -b "$dev" ] || { echo "the scratch volume $VOL is not attached here"; lsblk -o NAME,SERIAL,SIZE,MOUNTPOINT; exit 1; }
M=/mnt/mam-drill; mkdir -p "$M"
mount -o ro,nouuid,norecovery "$dev" "$M" 2>&1 || mount -o ro "$dev" "$M" 2>&1 || { echo "mount failed"; exit 1; }
echo "mounted $(findmnt -no SOURCE,FSTYPE,OPTIONS "$M")"
echo "top level: $(ls "$M" | head -20 | tr '\n' ' ')"
echo "id shift of the homes at snapshot time: $(cat "$M/.mam-id-shift" 2>/dev/null || echo 0) (a restored volume carries these ids; the next sandbox-host deploy shifts it)"
for h in "$M"/*/ "$M"/*/*/; do
  [ -d "$h/projects" ] || continue
  n="$(find "$h" -xdev -type f 2>/dev/null | wc -l)"; newest="$(find "$h" -xdev -type f -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)"
  echo "home ${h#$M/}: $(du -sh "$h" 2>/dev/null | cut -f1), $n files, newest $(date -u -d "@${newest:-0}" +%FT%TZ)"
  command -v git >/dev/null || { echo "   (no git on this host: repos listed by name) $(ls "$h"projects | head -12 | tr '\n' ' ')"; continue; }
  for p in "$h"projects/*/; do [ -d "$p/.git" ] && echo "   repo ${p#$h}: last commit $(git -c safe.directory='*' -C "$p" log -1 --format=%cI 2>/dev/null || echo unreadable), fsck $(git -c safe.directory='*' -C "$p" fsck --connectivity-only --no-progress >/dev/null 2>&1 && echo ok || echo FAILED)"; done | head -12
done
umount "$M" && rmdir "$M" && echo "unmounted"
