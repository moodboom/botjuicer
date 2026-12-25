#!/usr/bin/env bash
# devtools pack (docs/design/tooling.md T4): gh, ripgrep, jq and a python venv, installed USER-LEVEL into the member's home (~/.local/bin,
# ~/.local/venv): no apt, no root. Run by sandbox-entry in the background (timeout 600s) when MAM_TOOL_PACKS lists devtools, or by hand:
# `mam-tools install devtools`. Idempotent; the VERSION below is the stamp sandbox-entry compares with ~/.config/mam/tools/devtools.ok,
# so bumping a pinned version (and VERSION) reinstalls on every member's next start. ~65 MB of the member's storage.
# Every download is verified against a pinned SHA256 (the release's published sum: gh's checksums.txt, GitHub's asset digest for the others).
# VERSION: 1
set -euo pipefail
VERSION="$(sed -n 's/^# VERSION: //p' "$0" | head -1)"
BIN="$HOME/.local/bin"; mkdir -p "$BIN"
arch="$(uname -m)"; tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
GH=2.103.3; RG=15.2.0; JQ=1.8.2
case "$arch" in
	x86_64)
		gh_a=amd64;   gh_sum=4c806978ffce1cec70853302a56d70ac6da4f19bae7adca4e1a8ab00633dd91d
		rg_t=x86_64-unknown-linux-musl;  rg_sum=33e15bcf1624b25cdd2a55813a47a2f95dbe126268203e76aa6a585d1e7b149c
		jq_a=amd64;   jq_sum=b1c22172dd303f3be49e935aa56aa48a8b7a46e0bc838b4997d3bb451495870f ;;
	aarch64|arm64)
		gh_a=arm64;   gh_sum=ee32df2323c8847f5fac6cb6b4b69ca75828e9329a8f22f677021f7b3306ce63
		rg_t=aarch64-unknown-linux-gnu;  rg_sum=a740b91c82eaf9914cfedd353572f2791cbe0162c84101ee0951058f4dcbc90d
		jq_a=arm64;   jq_sum=8b85c817833814ddca00a144c33705546355afccf0cf39b188f3cdb48b852309 ;;
	*) echo "devtools: no build for $arch" >&2; exit 1 ;;
esac
get() { # get <url> <sha256> <out>
	curl -fsSL --retry 3 --connect-timeout 15 -o "$3" "$1"
	echo "$2  $3" | sha256sum -c - >/dev/null || { echo "devtools: checksum mismatch for $1" >&2; exit 1; }
}
echo "devtools $VERSION: gh $GH, ripgrep $RG, jq $JQ"
get "https://github.com/cli/cli/releases/download/v$GH/gh_${GH}_linux_$gh_a.tar.gz" "$gh_sum" "$tmp/gh.tgz"
tar -xzf "$tmp/gh.tgz" -C "$tmp" --strip-components=2 --wildcards '*/bin/gh'; install -m 755 "$tmp/gh" "$BIN/gh"
get "https://github.com/BurntSushi/ripgrep/releases/download/$RG/ripgrep-$RG-$rg_t.tar.gz" "$rg_sum" "$tmp/rg.tgz"
tar -xzf "$tmp/rg.tgz" -C "$tmp" --strip-components=1 --wildcards '*/rg'; install -m 755 "$tmp/rg" "$BIN/rg"
get "https://github.com/jqlang/jq/releases/download/jq-$JQ/jq-linux-$jq_a" "$jq_sum" "$tmp/jq"; install -m 755 "$tmp/jq" "$BIN/jq"
# python venv (needs python3-venv, in the base image): `source ~/.local/venv/bin/activate`; pip brought up to date.
[ -x "$HOME/.local/venv/bin/python" ] || python3 -m venv "$HOME/.local/venv"
"$HOME/.local/venv/bin/python" -m pip install --quiet --disable-pip-version-check --upgrade pip
"$BIN/gh" --version | head -1; "$BIN/rg" --version | head -1; "$BIN/jq" --version
echo "devtools $VERSION: done"
