# botjuicer member sandbox — ONE container per member (docs/design/portable-runtime.md).
#
#   tmux + ttyd + mam-chatd (the todo chat daemon on 7682, running the chat bridge on the
#   member's OWN Claude login; docs/design/chat-member-login.md) + + UNMODIFIED Claude Code (npm package, every sign-in method intact) +
#   the product's own ~/.claude context (sandbox/claude) + claw-attach / mam-sync.
#
# The member's home (/home/mam) is a persistent volume mounted at run time, so the
# image keeps nothing member-specific: product-owned files live in /opt/mam/skel and
# /usr/local/bin and are (re)seeded into the home by sandbox-entry on every start.
# The member signs in to Claude inside the container through Anthropic's own flow;
# the image carries no credential of any kind.
#
# Built on a Docker host by dev/sandbox-build.sh / deploy/build.sh (x86_64 on both deploys so far); nothing
# here is arch-specific.
# Multi-stage (docs/design/tooling.md): `base` is the image every member gets; `browser` (and any later variant named in server/lib/tools.json)
# is the same image plus root-installed packages. dev/sandbox-build.sh --variant <name> builds --target <name>.
# Layer order: the product's own files change with almost every commit, so they are the LAST layers of
# every final stage and a variant's packages sit BELOW them: `os` (everything installed) -> `os-<variant>` (+ its packages) -> the final
# stage (+ the product steps). With the variant on top of `base` instead, Chromium (646 MB) was reinstalled, stored and pushed again
# on nearly every build. The price: the product steps are written once per final stage and must stay the same text
# (test/deploy/prune.test.js compares them).
FROM debian:bookworm-slim AS os

ARG CLAUDE_CODE_VERSION=latest
ARG NODE_MAJOR=24
ARG TTYD_VERSION=1.7.7
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl gnupg git tmux python3 python3-venv util-linux procps less \
      openssh-client nano vim-tiny xfsprogs \
 && rm -rf /var/lib/apt/lists/*

# ttyd: Debian bookworm has no package, so take the official static release binary,
# checksum-verified against the release's SHA256SUMS (arm64 → aarch64, amd64 → x86_64).
RUN set -eu; arch="$(dpkg --print-architecture)"; \
    case "$arch" in arm64) t=aarch64 ;; amd64) t=x86_64 ;; *) echo "no ttyd build for $arch"; exit 1 ;; esac; \
    base="https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}"; \
    curl -fsSL -o /tmp/ttyd "$base/ttyd.$t"; curl -fsSL -o /tmp/SHA256SUMS "$base/SHA256SUMS"; \
    (cd /tmp && grep " ttyd.$t\$" SHA256SUMS | sed "s/ttyd.$t/ttyd/" | sha256sum -c -); \
    install -m 755 /tmp/ttyd /usr/local/bin/ttyd; rm -f /tmp/ttyd /tmp/SHA256SUMS; \
    ttyd --version

# Node (NodeSource) + Claude Code from npm (root-owned under /usr/lib: members cannot mutate the CLI). This copy is only the FALLBACK
# (first boot before the store is seeded, or a host without it): the live CLI is the shared read-only store at /opt/mam/claude (volume
# <prefix>-claude, written by the control plane's claudeStore.js), reached through the /usr/local/bin/claude shim, so a new version reaches
# every sandbox without a rebuild or restart. CLAW_NO_UPDATE=1 (below) stops claw-attach from running `claude update`, DISABLE_AUTOUPDATER=1
# stops the CLI's own updater (nothing in a sandbox can write the CLI; it would nag "Auto-update failed" in every pane).
RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version

# Documents (2026-12-11, every member): the programs and libraries Anthropic's pdf / docx / pptx / xlsx skills call. In the image, not
# in a pack: the home has no root for apt, and an image layer is stored once for all members where a pack is stored once per home.
# LibreOffice without its GUI (writer, calc, impress: Office files to PDF, rendering for a visual check, formula recalculation), poppler
# (pdftotext, pdftoppm), qpdf, pandoc; the Python libraries go to the SYSTEM python3 (`python` is python3), which a session uses unless
# the member activates their own venv; the npm ones are global and found by require() through NODE_PATH (below; ESM `import` ignores it).
# No tesseract (OCR of scanned pages) until someone needs it. The skills themselves arrive through the pack sandbox/tools/documents.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      poppler-utils qpdf pandoc python3-pip python-is-python3 fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/* \
 && pip install --no-cache-dir --break-system-packages \
      pypdf pdfplumber reportlab pdf2image openpyxl python-docx python-pptx pandas lxml defusedxml \
 && npm install -g docx pptxgenjs pdf-lib \
 && npm cache clean --force \
 && timeout 60 soffice --headless --version && pandoc --version | head -1 && pdftotext -v 2>&1 | head -1 && qpdf --version | head -1 \
 && python -c "import pypdf, pdfplumber, reportlab, pdf2image, openpyxl, docx, pptx, pandas, lxml, defusedxml" \
 && NODE_PATH=/usr/lib/node_modules node -e "require('docx'); require('pptxgenjs'); require('pdf-lib')"

RUN useradd -m -u 1000 -s /bin/bash mam

# --- variant: browser (tool_browser): Debian's chromium + the fonts headless rendering needs; members never download browsers into
# their quota. Runs --no-sandbox inside the container (CapDrop ALL has no userns/SUID sandbox; the container is the boundary): mam-browser.
FROM os AS os-browser
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && chromium --version

# --- the image every member gets
FROM os AS base
# >>> product steps (the same text in every final stage)
# Product-owned tooling (image, not volume) …
# The product's own files come as ONE bundle (server/lib/productBundle.js, staged by dev/sandbox-build.sh as product/): baked here as
# /opt/mam/image, the fallback. Every tool in /usr/local/bin is mam-shim, which prefers the LIVE product store the app publishes into
# the shared volume (/opt/mam/claude/product/current) - so product updates reach a running sandbox without a new image or a restart.
# Image-only: the claude shim, mam-shim itself and the managed settings (their hooks call /usr/local/bin/claw-attention = the shim).
COPY --chmod=755 bin/claude bin/mam-shim /usr/local/bin/
COPY product/ /opt/mam/image/
RUN chown -R root:root /opt/mam/image \
 && for n in claw-attach claw-attention mam-sync mam-browser mam-mail mam-transcribe mam-inbox mam-firecrawl mam-lookup mam-web-mcp mam-schedule mam-calendar mam-task mam-amazon mam-connect mam-model mam-tools mam-chatd.mjs mam-refresh-home sandbox-entry; do \
      test -x "/opt/mam/image/bin/$n" && ln -s mam-shim "/usr/local/bin/$n"; done \
 && ln -s image/tools.json /opt/mam/tools.json && ln -s image/tools /opt/mam/tools && ln -s image/chat /opt/mam/chat && ln -s image/skel /opt/mam/skel
COPY managed/managed-settings.json /etc/claude-code/managed-settings.json
ENV HOME=/home/mam \
    PATH=/home/mam/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CLAW_NO_UPDATE=1 \
    DISABLE_AUTOUPDATER=1 \
    IS_SANDBOX=1 \
    NODE_PATH=/usr/lib/node_modules \
    TTYD_PORT=7681 \
    MAM_CHATD_PORT=7682
USER mam
WORKDIR /home/mam
EXPOSE 7681 7682

ENTRYPOINT ["/usr/local/bin/sandbox-entry"]
# <<< product steps

# --- the browser variant: the same product steps on top of os-browser
FROM os-browser AS browser
# >>> product steps (the same text in every final stage)
# Product-owned tooling (image, not volume) …
# The product's own files come as ONE bundle (server/lib/productBundle.js, staged by dev/sandbox-build.sh as product/): baked here as
# /opt/mam/image, the fallback. Every tool in /usr/local/bin is mam-shim, which prefers the LIVE product store the app publishes into
# the shared volume (/opt/mam/claude/product/current) - so product updates reach a running sandbox without a new image or a restart.
# Image-only: the claude shim, mam-shim itself and the managed settings (their hooks call /usr/local/bin/claw-attention = the shim).
COPY --chmod=755 bin/claude bin/mam-shim /usr/local/bin/
COPY product/ /opt/mam/image/
RUN chown -R root:root /opt/mam/image \
 && for n in claw-attach claw-attention mam-sync mam-browser mam-mail mam-transcribe mam-inbox mam-firecrawl mam-lookup mam-web-mcp mam-schedule mam-calendar mam-task mam-amazon mam-connect mam-model mam-tools mam-chatd.mjs mam-refresh-home sandbox-entry; do \
      test -x "/opt/mam/image/bin/$n" && ln -s mam-shim "/usr/local/bin/$n"; done \
 && ln -s image/tools.json /opt/mam/tools.json && ln -s image/tools /opt/mam/tools && ln -s image/chat /opt/mam/chat && ln -s image/skel /opt/mam/skel
COPY managed/managed-settings.json /etc/claude-code/managed-settings.json
ENV HOME=/home/mam \
    PATH=/home/mam/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    CLAW_NO_UPDATE=1 \
    DISABLE_AUTOUPDATER=1 \
    IS_SANDBOX=1 \
    NODE_PATH=/usr/lib/node_modules \
    TTYD_PORT=7681 \
    MAM_CHATD_PORT=7682
USER mam
WORKDIR /home/mam
EXPOSE 7681 7682

ENTRYPOINT ["/usr/local/bin/sandbox-entry"]
# <<< product steps
