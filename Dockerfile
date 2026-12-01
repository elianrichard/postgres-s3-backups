# Both versions can be overridden with Railway service variables of the same name.
# PG_VERSION must be >= the major version of the database server being backed up
# (pg_dump can back up older servers, never newer ones).
ARG NODE_VERSION=26
ARG PG_VERSION=18

FROM node:${NODE_VERSION}-alpine AS build

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:${NODE_VERSION}-alpine

ARG PG_VERSION

RUN apk add --no-cache "postgresql${PG_VERSION}-client"

ENV NODE_ENV=production

WORKDIR /app

COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

USER node

# Exec form: node receives SIGTERM directly and the database URL is never
# passed through a shell.
CMD ["node", "dist/index.js"]
