FROM node:26-bookworm-slim AS build
WORKDIR /app

RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@12.29.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts

COPY tsconfig.json ./
COPY src/ ./src/
RUN pnpm run build && pnpm prune --prod --ignore-scripts --yes

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# Optional local image/video decoder. A text-only build can omit it entirely.
ARG IMDOT_FFMPEG=0
RUN if [ "$IMDOT_FFMPEG" = 1 ]; then apt-get update \
      && apt-get install -y --no-install-recommends ffmpeg \
      && rm -rf /var/lib/apt/lists/*; fi
RUN install -d -m 0700 -o node -g node /data
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY scripts/check-container.mjs ./scripts/
# Allow mode-0600 source checkouts. Keep application files root-owned
# and give the runtime user read access without changing directory modes.
RUN chmod 0644 package.json scripts/check-container.mjs

USER node
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD ["node", "scripts/check-container.mjs"]
CMD ["node", "dist/cli.js", "start", "-c", "/data/imdot.json"]
