#!/usr/bin/env bash
# webmcp pack (docs/design/tooling.md, "Web browsing for sessions"): Microsoft's Playwright MCP server, driving the sandbox's own headless
# Chromium (the `browser` tool: this pack is switched on by the same grant, tool_browser). Every Claude Code session in the sandbox
# gets the browser_* tools (open a page, read it as text, click, type, fill forms, screenshot, save as PDF) through the wrapper
# `mam-web-mcp`, registered here once as the user-scope MCP server `browser`.
# USER-LEVEL: ~/.local/share/mam/webmcp (about 20 MB), no apt, no root, no browser download (the image's Chromium is used).
# The version is pinned and every package is verified against the integrity hashes in package-lock.json (`npm ci`); install scripts
# are not run. Bump the pin + lock + VERSION together: sandbox-entry reinstalls when VERSION differs from ~/.config/mam/tools/webmcp.ok.
# VERSION: 1
set -euo pipefail
VERSION="$(sed -n 's/^# VERSION: //p' "$0" | head -1)"
src="$(cd "$(dirname "$0")" && pwd)"; dst="$HOME/.local/share/mam/webmcp"
mkdir -p "$dst"; cp "$src/package.json" "$src/package-lock.json" "$dst/"
echo "webmcp $VERSION: $(sed -n 's/.*"@playwright\/mcp": *"\([^"]*\)".*/@playwright\/mcp \1/p' "$dst/package.json" | head -1)"
( cd "$dst" && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --omit=dev --ignore-scripts --no-audit --no-fund )
[ -f "$dst/node_modules/@playwright/mcp/cli.js" ] || { echo "webmcp: the server did not install" >&2; exit 1; }
# Register it for every Claude Code session of this member (user scope, their own ~/.claude.json), once: a server the member
# removed or re-pointed by hand under the same name is theirs and is left alone.
if claude mcp get browser >/dev/null 2>&1; then echo "webmcp: MCP server 'browser' is already registered"
else claude mcp add --scope user browser -- mam-web-mcp; fi
echo "webmcp $VERSION: done"
