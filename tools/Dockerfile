# One image for every department tool; each compose service picks its server.
# Build: docker build -t ledgerline-tools ./tools
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --loglevel=error
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/app/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --loglevel=error && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY dev.mjs ./
USER node
# Overridden per service: node dist/<tool>/server.js
CMD ["node", "dist/finance/server.js"]
