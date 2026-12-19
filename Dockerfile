FROM node:18-alpine AS build

WORKDIR /replicator

COPY package.json .
COPY package-lock.json .
COPY tsconfig.json .
COPY *.ts .
COPY telemetry telemetry
RUN npm ci
RUN npm run build

FROM jinaga/jinaga-postgres-fact-keystore:5.3.0

WORKDIR /replicator

RUN apk add --no-cache nodejs npm

COPY --from=build /replicator/package.json .
COPY --from=build /replicator/package-lock.json .
COPY --from=build /replicator/dist/ .

ENV NODE_ENV=production

RUN npm ci

# No password is set here. The embedded PostgreSQL accepts connections on its
# unix socket only, and start.sh generates the passwords it still needs, or
# reads them from POSTGRES_PASSWORD, APP_PASSWORD or their _FILE forms.
ENV APP_USERNAME=repl
ENV APP_DATABASE=replicator

RUN apk add --update nodejs npm

COPY --from=build /replicator .

COPY start.sh /usr/local/bin/start.sh

RUN mkdir -p /var/lib/replicator/policies
VOLUME /var/lib/replicator/policies

ENV JINAGA_POLICIES=/var/lib/replicator/policies

RUN mkdir -p /var/lib/replicator/authentication
VOLUME /var/lib/replicator/authentication

ENV JINAGA_AUTHENTICATION=/var/lib/replicator/authentication

RUN mkdir -p /var/lib/replicator/subscriptions
VOLUME /var/lib/replicator/subscriptions

ENV JINAGA_SUBSCRIPTIONS=/var/lib/replicator/subscriptions

# Uploaded content objects. The content routes are mounted when a policy has a
# content section and this directory is set. The object store publishes with
# hard links, so keep the volume on a filesystem that supports them.
RUN mkdir -p /var/lib/replicator/content
VOLUME /var/lib/replicator/content

ENV JINAGA_CONTENT=/var/lib/replicator/content

# Liveness check for the container runtime. Uses the /health endpoint, which
# reports only that the process is alive and never depends on PostgreSQL, so a
# transient database outage cannot trigger a restart. Orchestrators should probe
# /ready separately to decide whether to route traffic.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD wget --quiet --tries=1 --spider "http://localhost:${PORT:-8080}/health" || exit 1

ENTRYPOINT [ "start.sh" ]