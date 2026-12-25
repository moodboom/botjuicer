#!/usr/bin/env bash
# Claude Code `Stop` hook (registered in ~/.claude/settings.json): ends the tmux
# claw session after the turn that completes a "checkpoint & stop" from the
# journal's 🛑 button.
#
# Why a hook: the button cannot queue a kill behind the checkpoint turn — `/exit`
# quits Claude Code immediately, even mid-turn — so the bridge (`claw_stop` op)
# drops a flag file and this hook, which Claude Code runs every time a turn ends,
# kills the session only when the flag is there. A flag older than 45 min is
# discarded unused, so a pressed-then-abandoned stop can never kill a later turn.
#
# Race guard: if 🛑 is clicked while a turn is RUNNING, that turn ends first and
# the injected `/checkpoint stop` is still queued — killing here would skip the
# checkpoint. So the flag is honored only when the last typed command in the
# transcript (the hook payload names it) is `/checkpoint stop`; otherwise the flag
# is left for the checkpoint turn to consume.
payload="$(cat)"
[ -n "$TMUX" ] || exit 0            # not inside tmux: nothing to kill
sock="${TMUX%%,*}"
sess="$(tmux -S "$sock" display-message -p '#S' 2>/dev/null)" || exit 0
[ -n "$sess" ] || exit 0
flag="$HOME/.cache/claw-stop/$sess"
[ -f "$flag" ] || exit 0
if [ -n "$(find "$flag" -mmin +45 2>/dev/null)" ]; then rm -f "$flag"; exit 0; fi
transcript="$(printf '%s' "$payload" | sed -n 's/.*"transcript_path":"\([^"]*\)".*/\1/p' | head -1)"
if [ -n "$transcript" ] && [ -r "$transcript" ]; then
	# Last user-TYPED line: tool results are role=user too, and a skill invocation
	# appends a second user line carrying the expanded SKILL.md (marked "isMeta":true)
	# right after the typed command line — both must be filtered out, or the guard
	# never sees the command and the flag is never honored. A typed slash command is
	# recorded as <command-name>/x</command-name>\n<command-args>…</command-args>.
	last="$(grep '"type":"user"' "$transcript" | grep -v '"tool_result"\|"isMeta":true' | tail -1)"
	printf '%s' "$last" | grep -q '<command-name>/checkpoint</command-name>\\n<command-args>stop' || exit 0
fi
rm -f "$flag"
# Leave a "stopped" marker: ttyd respawns claw-attach the moment the kill closes
# the pane, and claw-attach is create-and-attach, so without it the still-open
# browser pane re-creates the session within seconds (2026-10-06). claw-attach
# holds the pane instead of creating while the marker is younger than 10 min —
# it is NOT consumed (two attached panes = two respawns; a one-shot marker let the
# second one resurrect the session, 2026-10-08). Only an explicit ▶ start (5th
# claw-attach arg `start`) or age removes it.
touch "$flag.stopped"
# Detach the kill so this hook returns cleanly before the pane disappears.
nohup sh -c "sleep 2; tmux -S '$sock' kill-session -t '=$sess'" >/dev/null 2>&1 &
exit 0
