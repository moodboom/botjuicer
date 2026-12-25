#!/usr/bin/env bash
# documents pack (2026-12-11): Anthropic's own `document-skills` plugin for Claude Code (four skills: pdf, docx, pptx, xlsx),
# installed for EVERY member (ALWAYS below: no grant, not listed in MAM_TOOL_PACKS) by the member's own unmodified Claude Code, from
# Anthropic's public skills marketplace (github.com/anthropics/skills), at user scope. Nothing is copied into our bundle: the plugin stays
# Anthropic's and updates through the marketplace. The programs the skills call (LibreOffice, poppler, qpdf, pandoc, the Python and npm
# libraries) are in the sandbox IMAGE (sandbox/Dockerfile, "Documents"), not here.
# Run by sandbox-entry at a sandbox start, BEFORE the sessions come back (once per VERSION, at most 90 s), or by hand: `mam-tools install documents`.
# Left alone: a plugin the member switched off (`enabledPlugins` false) or already has, and a home whose Claude account already syncs the
# same four skills (~/.claude/skills/synced/*/{pdf,docx,pptx,xlsx}: a claude.ai login brings them; the plugin would list each one twice).
# MAM_DOCS_FORCE=1 installs over synced copies. Needs GitHub; a failure only leaves the .warn line `mam-tools` shows, and the next start tries again.
# ALWAYS: 1
# BEFORE_SESSIONS: 1   (sandbox-entry runs it to the end before it restores sessions: a plugin that arrives under an open session puts a dialog in it)
# VERSION: 1
set -euo pipefail
ID=document-skills@anthropic-agent-skills; MP=anthropic-agent-skills
command -v claude >/dev/null || { echo "documents: claude is not on PATH" >&2; exit 1; }
if python3 -c 'import json,sys; sys.exit(0 if (json.load(open(sys.argv[1])).get("enabledPlugins") or {}).get(sys.argv[2]) is False else 1)' "$HOME/.claude/settings.json" "$ID" 2>/dev/null; then
	echo "documents: $ID is switched off in your settings: left alone"; exit 0
fi
if [ -z "${MAM_DOCS_FORCE:-}" ]; then
	for d in "$HOME"/.claude/skills/synced/*/; do
		[ -f "$d/pdf/SKILL.md" ] && [ -f "$d/docx/SKILL.md" ] && [ -f "$d/pptx/SKILL.md" ] && [ -f "$d/xlsx/SKILL.md" ] || continue
		echo "documents: your Claude account already brings the pdf, docx, pptx and xlsx skills: nothing to install"; exit 0
	done
fi
if timeout 30s claude plugin list --json 2>/dev/null | grep -q "\"$ID\""; then echo "documents: $ID is already installed"; exit 0; fi
timeout 30s claude plugin marketplace list 2>/dev/null | grep -q "$MP" || timeout 120s claude plugin marketplace add anthropics/skills
timeout 180s claude plugin install "$ID" --scope user
timeout 30s claude plugin list --json 2>/dev/null | grep -q "\"$ID\"" || { echo "documents: $ID did not install" >&2; exit 1; }
echo "documents: done (new sessions have the pdf, docx, pptx and xlsx skills)"
