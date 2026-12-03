FROM node:22-alpine
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY config ./config
COPY src ./src

# Local file storage and the standalone data store live under /app/backend
RUN mkdir -p /app/backend && chown -R node:node /app/backend
USER node

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "src/server.js"]
