# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Build
npm run build        # TypeScript compilation → dist/

# Development (auto-recompile on .ts changes, uses devenv/ config + local PostgreSQL)
npm run dev

# Start (requires a prior build)
npm start
```

There are no unit tests (`npm test` is a placeholder). Manual API tests live in `http/` and can be run with the HttpYac VS Code extension. `test/upgrade/` is a Docker harness for releases: `build-rc.sh [package.tgz ...]` builds a candidate image (optionally against unpublished jinaga-server or jinaga tarballs), and `run.sh` upgrades a data folder written by the previous release in place, then probes the release's features against both images. Its `release` section, which CI runs on pull requests, upgrades from the version in `package.json` (see `test/upgrade/README.md`).

## Architecture

The Jinaga Replicator is a **fact storage and distribution node** in a Jinaga mesh network. It wraps `jinaga-server` (which handles the core fact store and WebSocket sync) with authentication, policy enforcement, upstream replication, and observability.

### Startup flow (`index.ts`)

1. Initialize OpenTelemetry (`telemetry/`) before any other imports, then configure `Trace` and set its level from `LOG_LEVEL` (an invalid value is thrown as the first step of initialization)
2. Load JWT authentication providers from `JINAGA_AUTHENTICATION` directory
3. Load security policies from `JINAGA_POLICIES` directory
4. Connect to PostgreSQL via `JINAGA_POSTGRESQL`
5. Start Express on `PORT` (default 8080), mounting `JinagaServer` (from `jinaga-server`). `/jinaga` is mounted before initialization runs, behind a gate that answers 503 (never 404) until the handler chain is ready
6. Load subscriptions from `JINAGA_SUBSCRIPTIONS` directory and connect to upstream replicators discovered from `REPLICATOR_UPSTREAM_N` env vars
7. Register graceful shutdown on SIGINT/SIGTERM

Before opening the fact store, initialization waits (`databaseSetup.ts`) for the marker file named by `JINAGA_DATABASE_SETUP_MARKER`, which `start.sh` writes once it has applied the schema upgrade; `/ready` reports `database setup` meanwhile. Outside the image the variable is unset and nothing waits. It then retries `JinagaServerInstance.ready()` every 5 seconds until the database has the schema and grants this jinaga-server needs, and `/ready` reports `database not ready` meanwhile.

### Key modules

- **`authenticate.ts`** — Builds a JWT authentication function for `JinagaServer`. Reads `.provider` files (one per provider); each file matches on `iss`/`aud` and resolves the signing key either from a static `key`/`key_id` (RSA PEM or symmetric secret) or dynamically from a `jwks_uri` endpoint by the token's `kid` (with caching and cache-miss refetch via `jwks-rsa`, supporting RS256 key rotation). Verification is async (awaited) and constrained by an explicit algorithm allowlist (RS256 for asymmetric/JWKS keys, HMAC family for symmetric keys). A JWKS lookup is classified: only jwks-rsa's `SigningKeyNotFoundError` (the endpoint answered, and does not publish that `kid`) is a 401; an unreachable endpoint, non-2xx response, timeout, or rate-limit yields 503 `Authentication provider unavailable` with `Retry-After`, so a valid token during an outage is not reported as a bad token. Every 401 carries a `WWW-Authenticate: Bearer realm="…"` challenge; a bad token's adds `error="invalid_token"` and one of the fixed `TOKEN_ERRORS` descriptions, which is also the body and the log line (an expired token is reported as expired). A 503 carries no challenge. Every failure response is sent as `text/plain` with `X-Content-Type-Options: nosniff` via `sendAuthenticationError`, since `res.send` of a string otherwise makes Express label a diagnostic as `text/html`. The request user's `profile.displayName` is taken from the first of the OIDC §5.1 `name`, `preferred_username`, or the legacy non-standard `display_name` claims that carries a non-blank string — claims are type-checked rather than coalesced, since `jinaga-server` passes the value to the client as a required string without examining it. Supports anonymous access if `allow-anonymous` marker file is present, but only for a request with no `Authorization` header: a header that is present and is not a bearer credential (the scheme is matched in any letter case) is a 401 either way.

- **`loadPolicies.ts`** — Reads `.policy` files containing Jinaga authorization, distribution, and purge rules. Merges them into a single `RuleSet` for `JinagaServer`. Security is bypassed entirely if `no-security-policies` marker file is present.

- **`policyReloader.ts`** — Optional (`JINAGA_POLICIES_WATCH=true`) lazy hot-reload of policies. Rather than a background filesystem watcher, it exposes a cheap `checkForChanges()` that the `/jinaga` wrapper calls per request: it fingerprints the `.policy` files and the `no-security-policies` marker by size + mtime (via `stat`, so it works over network mounts like SMB/NFS where inotify events are not delivered, with no idle poll loop) and, when the fingerprint changes, triggers a background reload. The reload re-runs `loadPolicies`, rebuilds a `JinagaServer` instance from the new rules, re-attaches subscriptions, and atomically swaps the instance delegated to from `/jinaga` (in-flight requests finish against the old instance, whose subscriptions are stopped and pools closed after a grace period). A parse failure keeps the current rules and logs a warning rather than crashing.

- **`subscriptions.ts`** — Reads `.subscription` files (Jinaga specification syntax), starts observers against upstream replicators to pull matching facts into the local store. An upstream rejection is classified from the `HttpError` that jinaga's web client now throws: a retryable status (5xx/408/429) logs a warning, while any other 4xx logs an error naming the status and the upstream's reason, since jinaga no longer retries those and the subscription stays stalled until the cause is fixed.

- **`findUpstreamReplicators.ts`** — Discovers upstream replicator URLs from `REPLICATOR_UPSTREAM_1`, `REPLICATOR_UPSTREAM_2`, … env vars.

- **`health.ts`** — Provides unauthenticated `/health` (liveness) and `/ready` (readiness) endpoints. Liveness always returns 200 and performs no dependency checks (so a database outage can't trigger a container restart). Readiness returns 503 until initialization completes, then verifies PostgreSQL connectivity (`SELECT 1` via a dedicated single-connection pool) on each probe. The not-ready `reason` separates `initializing` from `initialization failed` (recorded by `setInitializationFailed` when the startup catch in `index.ts` fires, since nothing retries) `database unavailable`, `database setup` (while initialization waits for `start.sh`'s schema upgrade), and `database not ready` (while it waits for a database with the schema this version needs). Both are registered before async initialization so they respond throughout startup; `notReadyReason()` is shared with the `/jinaga` gate so a request to a real route gets the same diagnosis as a probe. The Dockerfile's `HEALTHCHECK` probes `/health`.

- **`start.sh`** — The image's entrypoint. Starts PostgreSQL (through the postgres image's entrypoint, whose `initdb.d` scripts from `jinaga-postgres-fact-keystore` run only on an empty data folder) and the replicator together. Once PostgreSQL answers on TCP (the entrypoint's temporary init server listens on no TCP address), it applies `jinaga-server`'s idempotent `setup.sql` and `grant.sql` in one transaction as the superuser, so a data folder from an earlier version receives later schema changes and their grants, then writes the marker. `JINAGA_SKIP_DATABASE_SETUP=true` skips that. A failed setup fails initialization, unless `JINAGA_POSTGRESQL` is set, since the image's own database may then be unused. It traps SIGTERM/SIGINT and stops the replicator, then PostgreSQL (fast shutdown, with the signal repeated because the entrypoint ignores it while it initializes a data folder); if either process exits on its own it stops the other and exits with that status. `repair-edge-order.sql` (for 3.x databases with edges out of fact-id order) is never run automatically; the README documents the manual procedure.

- **`saveLineLimit.ts`** — Reads `JINAGA_MAX_SAVE_LINE_BYTES` into `JinagaServer`'s `maxSaveLineBytes` (default 1 MiB, deliberately below jinaga-server's 16 MiB; the reasoning is in the file). An invalid value fails initialization.

- **`authenticationRealm.ts`** — Reads `JINAGA_AUTHENTICATION_REALM` into the realm of `authenticate.ts`'s challenges (default `jinaga`). A value that cannot be sent as a quoted string unescaped fails initialization. It is not passed to `JinagaServer`, whose own 401s use its default realm (see #88).

- **`feedLog.ts`** — Reads `JINAGA_FEED_LOG` into `JinagaServer`'s `feedLog` (default off). `true` together with `JINAGA_POLICIES_WATCH=true` fails initialization, because a reload runs two `JinagaServer` instances at once and only one per database may keep a feed log. A value other than `true` or `false` also fails initialization.

- **`telemetry/`** — OpenTelemetry SDK setup. Activates gRPC OTLP exporters when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; falls back to console output otherwise. Only `http` is instrumented by default, and metrics are exported every 15 s (`exportInterval.ts`); an invalid interval throws while `initialize.ts` loads, so the process exits. `shutdownTelemetry` also shuts down the `MeterProvider`, which the SDK does not own. `dependency` records only `success` on its histogram, because the `data` of a feed is its hash and would keep a series per feed; `data` stays on the span. `OpenTelemetryTracer` implements `debug` as well as `info`/`warn`/`error`, so `LOG_LEVEL=debug` detail reaches OpenTelemetry. `metric` records each measurement on a gauge created once per key, with the message as an attribute (feed usage messages are split into `shape` and `instance`), since creating an instrument per call leaked.

### Configuration (environment variables)

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default 8080) |
| `JINAGA_POSTGRESQL` | PostgreSQL connection string |
| `JINAGA_POLICIES` | Path to directory of `.policy` files |
| `JINAGA_POLICIES_WATCH` | Set to `true` to hot-reload `.policy` files without a restart, via a per-request `stat`-based staleness check (default off) |
| `LOG_LEVEL` | Trace threshold: `debug`, `info`, `warn` or `error` (default `info`); set in `index.ts` right after `startTracer()`, and an invalid value fails initialization. Accepted values come from `telemetry/logLevel.ts`, a `Record<TraceLevel, true>` |
| `JINAGA_MAX_SAVE_LINE_BYTES` | Largest line in a graph-format save, in effect the largest fact (default 1 MiB); invalid fails initialization |
| `JINAGA_FEED_LOG` | `true` serves frequently read feeds from a feed log (default off); one replicator per database, and not with `JINAGA_POLICIES_WATCH` |
| `JINAGA_SKIP_DATABASE_SETUP` | `true` skips `start.sh`'s schema upgrade (default off) |
| `POSTGRES_POOL_MAX`, `POSTGRES_IDLE_TIMEOUT_MILLIS`, `POSTGRES_CONNECTION_TIMEOUT_MILLIS` | Pool settings read by `jinaga-server` (defaults 10, 30000, 0); an invalid value makes `JinagaServer.create` throw |
| `JINAGA_AUTHENTICATION` | Path to directory of `.authentication` files |
| `JINAGA_AUTHENTICATION_REALM` | Realm named in the replicator's 401 challenges (default `jinaga`); invalid fails initialization |
| `JINAGA_SUBSCRIPTIONS` | Path to directory of `.subscription` files |
| `REPLICATOR_UPSTREAM_N` | Numbered upstream replicator URLs (HTTP/HTTPS) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OpenTelemetry collector gRPC endpoint |
| `OTEL_SERVICE_NAME` | Service name for telemetry (default: `jinaga-replicator`) |
| `OTEL_NODE_ENABLED_INSTRUMENTATIONS` | Comma-separated libraries to instrument (default `http`) |
| `OTEL_METRIC_EXPORT_INTERVAL` | Milliseconds between metric exports (default 15000); invalid exits at startup |

### Local development

`devenv/` contains sample policies, authentication, and subscription files used by `npm run dev`. The dev script connects to a local PostgreSQL at `postgresql://appuser:apppw@localhost:5432/appdb`.

`mesh/` contains a Docker Compose setup for running a multi-node local mesh.

### Deployment

Docker images are built and published via `.github/workflows/docker-image.yml`. The image is Alpine-based with a multi-stage build on `jinaga/jinaga-postgres-fact-keystore` (PostgreSQL 14; keep the major version, since a mounted data folder cannot move across it); configuration directories are mounted as volumes at runtime. Replication between replicators is pull-only: `jinaga-server`'s `PostgresQueue` stores nothing, so facts saved to a replicator are not pushed upstream.
