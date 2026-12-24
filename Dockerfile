FROM node:26-alpine AS client-build

WORKDIR /app
COPY client/package*.json ./client/
RUN cd client && npm ci
COPY client ./client
RUN cd client && npm run build

FROM node:26-alpine AS server-build

RUN apk add --no-cache python3 make g++

WORKDIR /app
COPY server/package*.json ./server/
RUN cd server && npm ci
COPY server ./server
RUN cd server && npx prisma generate

FROM node:26-alpine

RUN apk add --no-cache openssl

ENV NODE_ENV=production
ENV SQLITE_URL=file:/app/prisma/dev.db
WORKDIR /app

COPY --from=server-build /app/server /app
COPY --from=client-build /app/client/dist /app/public

EXPOSE 3000

CMD ["sh", "-c", "npx prisma db push && npx prisma db seed && node index.js"]
