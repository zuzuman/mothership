# Build: Vite front end + compiled API. Run: node with production deps only.
FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && chmod -R a+rX dist dist-server

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 STATIC_DIR=dist
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/dist-server ./dist-server
EXPOSE 3000
USER node
CMD ["node", "dist-server/index.js"]
