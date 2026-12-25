# botjuicer app image: the Node control plane plus the bash/ssh/python3 the project bridge shells out to. (The exec channel
# is HTTP to the in-sandbox mam-chatd, so no aws CLI / session-manager-plugin is needed. iptables = the `netguard` service,
# server/netguard.js, bookworm's default nft backend matches the hosts.)
FROM node:24-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl bash git openssh-client python3 iptables \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# The chat's bridge (journal-app/bin/bp-claude-bridge) runs headless Claude Code on OUR API key (journal-chat skill).
RUN npm install -g @anthropic-ai/claude-code && claude --version
COPY server ./server
# journal-app/ = dashboard/ (the SPA), bin/ (bridges + MCP), chat/ (the bridge's CLAUDE.md), claw-models.json.
COPY journal-app ./journal-app
# sandbox/ = the product's files inside a member sandbox: published into the shared store at boot (server/lib/productStore.js), so an
# app roll updates every RUNNING sandbox without a restart.
COPY sandbox ./sandbox
# connect/ = the installers served by routes/connect.js (GET /c/<code>.ps1) and the agent they embed.
COPY connect ./connect
ENV MAM_HOST=0.0.0.0 MAM_PORT=3000 MAM_DB=/data/mam.sqlite
# Non-root; /data is created owned by it so a fresh named volume inherits the ownership (that comes from the directory).
# No `VOLUME /data`: every stack mounts its named volume there (app, mailgw, litestream, restore), and the line gave each service that
# does NOT (netguard, dockerproxy, bridges) an anonymous, empty volume that outlived its container.
# So a bare `docker run` of this image without `-v <volume>:/data` keeps its database in the container and loses it with it.
RUN mkdir -p /data /claude-store && chown node:node /data /claude-store
USER node
EXPOSE 3000
# the app handles SIGUSR2 (index.js: hold sandbox changes for a roll); roll.sh signals only an app whose image says so
LABEL mam.rollhold="1"
CMD ["node", "server/index.js"]
