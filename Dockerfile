# TradeMax web (self-hosted): the desktop app's UI in the browser + a server with the 24/7 alert engine.
# Build: docker compose build   ·   Run: docker compose up -d   (see DEPLOY.md)

# ── 1. Build the web app (dist-web) and the server bundle (dist-server) ──
FROM node:22-bookworm-slim AS build
WORKDIR /src
# Electron / Playwright binaries are not needed to build the web version.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npx vite build --mode web && node scripts/build-server.mjs

# ── 2. Runtime: Node + the Chromium the alert engine and PDF export use ──
FROM node:22-bookworm-slim
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY server/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund \
 && npx playwright-core install --with-deps chromium \
 && apt-get update && apt-get install -y --no-install-recommends tini fonts-dejavu-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* && npm cache clean --force
COPY --from=build /src/dist-web ./dist-web
COPY --from=build /src/dist-server ./dist-server
# The desktop app's main-process modules, used unchanged by the server (feeds, AI, notifications, SSO checks).
COPY electron ./electron
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 TRADEMAX_APP_DIR=/app TRADEMAX_DATA_DIR=/data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist-server/main.mjs"]
