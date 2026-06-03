# Multi-stage build for the Tourism embedded app.
# Build context is the repo root (Coolify base_directory = /).

# --------------------------------------------------------------- builder
FROM node:20-alpine AS builder
WORKDIR /work
RUN apk add --no-cache git python3 make g++
RUN npm install -g pnpm@9

COPY package.json pnpm-workspace.yaml ./
COPY packages/core ./packages/core
COPY apps/tourism ./apps/tourism

RUN pnpm install --no-frozen-lockfile

WORKDIR /work/apps/tourism
RUN pnpm exec vite build

# --------------------------------------------------------------- runtime
FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN apk add --no-cache git

COPY --from=builder /work/package.json /work/pnpm-workspace.yaml ./
COPY --from=builder /work/node_modules ./node_modules
COPY --from=builder /work/packages ./packages
COPY --from=builder /work/apps/tourism/package.json ./apps/tourism/package.json
COPY --from=builder /work/apps/tourism/node_modules ./apps/tourism/node_modules
COPY --from=builder /work/apps/tourism/dist ./apps/tourism/dist

COPY apps/tourism/server.js ./apps/tourism/server.js

EXPOSE 3000
ENV PORT=3000 HOST=0.0.0.0
WORKDIR /app/apps/tourism
CMD ["node", "server.js"]
