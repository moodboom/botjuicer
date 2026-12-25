---
name: keep-upload
description: Keep a file the member attached (📎 / pasted) by putting it into the current project. Attached files land in the temporary folder ~/.claw-uploads/ and are deleted after about a week. Use whenever the member says to keep, save, store, add or file an attachment or upload ("keep this PDF", "add it to the project", "save that under docs"), or when a path under ~/.claw-uploads/ is in the conversation and the member treats the file as something the project should hold.
---

# keep-upload — move an attached file into the project

The 📎 button and clipboard paste put a file in `~/.claw-uploads/` and type its path into the session. That folder is a
temporary bucket: files older than about 7 days are pruned. A file is kept only once it is in the project.

Reading an attachment (answering a question about it) needs none of this. Do the steps below only when the member wants
the file kept, or clearly treats it as part of the project.

## Steps

1. **Find the file.** Use the `~/.claw-uploads/...` path from the conversation. If the member names no path, take the newest:
   `ls -t ~/.claw-uploads | head -5`. If more than one recent file could be meant, ask which.
2. **Pick the name.** Uploads are stored as `<digits>-<original name>` (documents) or `img-<digits>.jpg` (images, already
   downscaled). Drop the `<digits>-` prefix to get the original name back. An `img-…jpg` has no original name: give it a
   short descriptive one from its content or the member's words (`kitchen-floorplan.jpg`).
3. **Pick the place.** Where the member said, if they said. Otherwise follow the project: an existing folder that already
   holds this kind of file (`docs/`, `assets/`, `invoices/` …), else `docs/` for documents and `images/` for pictures,
   created if absent. Do not ask when one place is the obvious fit.
4. **Copy, never overwrite.** From the project root: `cp -n -- "<upload path>" "<dest>"`. If the destination exists and
   differs, add a suffix (`-2`) or ask. Leave the upload where it is; it expires by itself.
5. **Save it in the project's history.** Commit ONLY that file, with nothing else that happens to be staged or modified:
   `git add -- "<dest>" && git commit -q -m "Add <name>" -- "<dest>"`, then `git push -q` when the project has an
   upstream (`git rev-parse --abbrev-ref @{u}` succeeds). A failed push is not a failure of the task: the file is kept;
   say that syncing is pending.
6. **Tell the member** in plain words where it is: "Saved as docs/lease-2026.pdf in this project." No git vocabulary
   unless they use it. If the project has a place that indexes its documents (a README list, a notes file), offer to
   link it there; do not edit other files unasked.

## Notes

- Not in a project (no git repository at the working directory): say so and ask which project should hold the file.
- Several files at once: same steps, one commit for the set.
- Bigger than about 50 MB, or something that looks private (keys, credentials, an ID scan) going to a project with an
  upstream: say what it is and confirm before committing.
