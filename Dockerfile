FROM node:22-alpine AS base
WORKDIR /app

COPY backend/package*.json ./
RUN npm install --omit=dev

COPY backend ./backend

ENV NODE_ENV=production
EXPOSE 3000

CMD ["node", "backend/src/server.js"]
