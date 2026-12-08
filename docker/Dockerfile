# syntax=docker/dockerfile:1

FROM --platform=$BUILDPLATFORM node:22-alpine AS builder
WORKDIR /app

RUN corepack enable && corepack prepare pnpm@11.10.0 --activate

COPY pnpm-workspace.yaml pnpm-lock.yaml* package.json tsconfig.base.json ./
COPY packages/gardit/package.json packages/gardit/tsconfig.json packages/gardit/tsup.config.ts ./packages/gardit/
COPY packages/guardit/package.json packages/guardit/tsconfig.json packages/guardit/tsup.config.ts ./packages/guardit/
COPY packages/server/package.json packages/server/tsconfig.json packages/server/tsup.config.ts ./packages/server/

RUN pnpm install --frozen-lockfile || pnpm install

COPY packages/gardit ./packages/gardit
COPY packages/guardit ./packages/guardit
COPY packages/server ./packages/server

RUN pnpm build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder /app/packages/gardit/package.json ./packages/gardit/
COPY --from=builder /app/packages/gardit/dist ./packages/gardit/dist
COPY --from=builder /app/packages/server/package.json ./packages/server/
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/server/node_modules ./packages/server/node_modules

# Install optional pg & ioredis drivers in /app/packages/node_modules (no workspace:* package.json)
# so Node ESM resolves both pg and ioredis from packages/server and packages/gardit without devDependencies
RUN npm install --prefix /app/packages --no-save --no-package-lock --omit=dev pg ioredis \
 && (cd /app/packages/server && node -e "Promise.all([import('./dist/index.js'), import('gardit'), import('pg'), import('ioredis')]).then(() => console.log('RUNTIME_OK'))")

USER node
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/server/dist/bin.js"]
