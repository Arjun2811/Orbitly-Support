FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Bake the embedding model into the image so cold starts don't download it.
RUN node -e "import('./dist/src/rag/embedder.js').then(m => m.warmEmbedder()).then(() => console.log('embedding model cached'))"
EXPOSE 8787
CMD ["node", "dist/src/server.js"]
