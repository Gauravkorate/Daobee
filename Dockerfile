FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js index.html ./
COPY backend/ ./backend/
COPY css/ ./css/
COPY js/ ./js/

ENV HOST=0.0.0.0
ENV PORT=4173

RUN mkdir -p /app/data

EXPOSE 4173

CMD ["node", "server.js"]
