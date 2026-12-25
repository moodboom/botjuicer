#!/usr/bin/env bash
# frontend pack (2026-12-10): Anthropic's own `frontend-design` plugin for Claude Code (one skill: visual identity for a NEW page,
# site or dashboard), installed for EVERY member (ALWAYS below: no grant, not listed in MAM_TOOL_PACKS) by the member's own unmodified
# Claude Code, from Anthropic's official marketplace, at user scope. Nothing is copied into our bundle: the plugin stays Anthropic's and
# updates through the marketplace. An installed skill costs a session one description line until frontend work starts.
# Run by sandbox-entry at a sandbox start, BEFORE the sessions come back (once per VERSION, at most 90 s), or by hand: `mam-tools install frontend`.
# The member's choice wins: a plugin they switched off (`enabledPlugins` false) or already have is left alone. Needs GitHub; a failure
# only leaves the .warn line `mam-tools` shows, and the next start tries again.
# The product's own rule for layouts is the skill `responsive-fit`, which also says where this plugin's taste does NOT apply.
# ALWAYS: 1
# BEFORE_SESSIONS: 1   (sandbox-entry runs it to the end before it restores sessions: a plugin that arrives under an open session puts a dialog in it)
# VERSION: 1
set -euo pipefail
ID=frontend-design@claude-plugins-official; MP=claude-plugins-official
command -v claude >/dev/null || { echo "frontend: claude is not on PATH" >&2; exit 1; }
if python3 -c 'import json,sys; sys.exit(0 if (json.load(open(sys.argv[1])).get("enabledPlugins") or {}).get(sys.argv[2]) is False else 1)' "$HOME/.claude/settings.json" "$ID" 2>/dev/null; then
	echo "frontend: $ID is switched off in your settings: left alone"; exit 0
fi
if timeout 30s claude plugin list --json 2>/dev/null | grep -q "\"$ID\""; then echo "frontend: $ID is already installed"; exit 0; fi
timeout 30s claude plugin marketplace list 2>/dev/null | grep -q "$MP" || timeout 120s claude plugin marketplace add anthropics/claude-plugins-official
timeout 180s claude plugin install "$ID" --scope user
timeout 30s claude plugin list --json 2>/dev/null | grep -q "\"$ID\"" || { echo "frontend: $ID did not install" >&2; exit 1; }
echo "frontend: done (new sessions have the frontend-design skill)"
