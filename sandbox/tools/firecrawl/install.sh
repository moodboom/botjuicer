#!/usr/bin/env bash
# firecrawl pack (docs/design/tooling.md, "Firecrawl (member's own key)"): the Firecrawl MCP server (search, scrape, crawl, map, extract) that a
# member's sessions get once they connect their OWN firecrawl.dev account (project settings, Web search; `mam-firecrawl setup`).
# ON DEMAND: no tool grant and nothing at sandbox start; `mam-firecrawl setup` runs `mam-tools install firecrawl` (the marker below lets
# mam-tools install it although MAM_TOOL_PACKS does not list it). This installer does NOT register the MCP server: setup does, once the key is saved.
# USER-LEVEL: ~/.local/share/mam/firecrawl, no apt, no root. The version is pinned and every package is verified against the integrity hashes
# in package-lock.json (`npm ci`); install scripts are not run. Needs node >= 22 (the sandbox has 24). Bump the pin + lock + VERSION together.
# ONDEMAND: 1
# VERSION: 1
set -euo pipefail
VERSION="$(sed -n 's/^# VERSION: //p' "$0" | head -1)"
src="$(cd "$(dirname "$0")" && pwd)"; dst="$HOME/.local/share/mam/firecrawl"
mkdir -p "$dst"; cp "$src/package.json" "$src/package-lock.json" "$dst/"
echo "firecrawl $VERSION: $(sed -n 's/.*"firecrawl-mcp": *"\([^"]*\)".*/firecrawl-mcp \1/p' "$dst/package.json" | head -1)"
( cd "$dst" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund )
[ -f "$dst/node_modules/firecrawl-mcp/dist/index.js" ] || { echo "firecrawl: the server did not install" >&2; exit 1; }
echo "firecrawl $VERSION: done"
