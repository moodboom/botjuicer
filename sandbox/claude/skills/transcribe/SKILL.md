---
name: transcribe
description: Transcribe, translate or summarize an audio or video file, or answer what is said in it, with the helper `mam-transcribe` (speech to text through the app's service). Use whenever the member attaches or names a recording, voice note, meeting, lecture, podcast or video (mp3, m4a, wav, ogg, flac, mp4, mov, webm, mkv ...) and wants its words - transcribed, translated, summarized, quoted or searched. Works in any project and any session; you cannot hear audio yourself.
---

# transcribe — what is said in an audio / video file

You cannot hear. `mam-transcribe` sends the file to the app's speech-to-text service and prints the words.

1. Run `mam-transcribe <file>` (a path; an attachment is in `~/.claw-uploads/`). The language is detected automatically; when the
   member names it, pass `--language es` (an ISO 639-1 code). Output: the transcript on stdout, one `[mm:ss] ...` line per segment,
   and a `language ... duration ...` note on stderr. A long file takes a while (up to a few minutes): wait for it.
2. **Translation**: transcribe in the original language, then translate the text yourself into whatever language the member wants.
   `--translate` is whisper's own speech-to-English and is only the fallback (it is English only, and cruder).
3. Show the result in the conversation (or the summary / answer they asked for). Save it to a file ONLY when asked: next to the
   media as `<name>.transcript.txt` (`-o <file>` writes it for you), or in the project when they want to keep it.

Limits to know, and to tell the member when they matter:
- A per-file size limit that depends on the member's plan (25 MB on the smallest, up to 100 MB) and a daily budget of transcribed minutes per member (`mam-transcribe --status` shows today's use).
- Speech only: no picture, no music, no sound effects. The model is small, so names, numbers and noisy audio come out wrong:
  say so when the text looks garbled, and do not present it as a verbatim record.
- Exit 1 = refused or failed; the message says why (too big, budget used up, a transcription already running, no speech found):
  pass it on. Exit 2 = not available in this sandbox: tell the member plainly it needs a sandbox restart, or that this deploy has no
  transcription service; do not try to work around it.
- If `mam-transcribe` is not found on PATH, the sandbox image predates it: run `/opt/mam/claude/product/current/bin/mam-transcribe`
  instead, and tell the member the sandbox needs an image update + restart.
