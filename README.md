# Jinaga Replicator

The Jinaga Replicator is the central infrastructure component of a Jinaga network.
It plays the role of:
- Database
- REST API
- Message queue
- WebSocket server

Connect your application to the Replicator to store and share facts.
Connect replicators to one another to share facts across a network.

To get started, create a Replicator of your very own using [Docker](https://www.docker.com/products/docker-desktop/).
To experiment, you will want to run a Replicator with no security policies.

```
docker pull jinaga/jinaga-replicator-no-security-policies
docker run -d --name my-replicator -p8080:8080 jinaga/jinaga-replicator-no-security-policies
```

This creates and starts a new container called `my-replicator`.
The container is listening at port 8080 for commands.
Use a tool like [Postman](https://www.postman.com/) to `POST` messages to `http://localhost:8080/jinaga/write` and `/read`.
Or configure a Jinaga client to connect to the Replicator.

```typescript
import { JinagaBrowser } from "jinaga";

export const j = JinagaBrowser.create({
    httpEndpoint: "http://localhost:8080/jinaga"
});
```

Learn more at [jinaga.com](https://jinaga.com/documents/replicator/).

## Authentication

The Jinaga Replicator supports authentication using JSON Web Tokens (JWT).
You can configure authentication providers by placing JSON files in the authentication folder.

### Authentication Folder

To use authentication, mount a directory containing your authentication provider files to the container's `/var/lib/replicator/authentication` directory as read-only:

```bash
docker run -d --name my-replicator -p8080:8080 -v /path/to/your/authentication:/var/lib/replicator/authentication:ro jinaga/jinaga-replicator
```

Replace `/path/to/your/authentication` with the path to the directory on your host machine that contains your authentication provider files with a `.provider` extension.

### JSON Provider File Specification

A provider can resolve signing keys in one of two mutually exclusive ways:

1. **Static key** — pin a single key with `key_id` and `key`. Best for offline or symmetric (shared-secret) setups.
2. **JWKS endpoint** — declare a `jwks_uri` and the replicator resolves the signing key dynamically by the token's `kid` against the issuer's JWKS document (e.g. `.well-known/jwks.json`). Keys are cached and re-fetched on a cache miss, so issuer key rotation (including KMS-backed rotation) is picked up automatically without regenerating the file.

A provider file must use exactly one of these modes. Specifying `jwks_uri` together with `key` or `key_id` is rejected at startup.

A **static key** provider has this shape:

```json
{
    "provider": "string",
    "issuer": "string",
    "audience": "string",
    "key_id": "string",
    "key": "string"
}
```

A **JWKS endpoint** provider has this shape:

```json
{
    "provider": "string",
    "issuer": "string",
    "audience": "string",
    "jwks_uri": "string"
}
```

- `provider`: A unique identifier for the authentication provider.
- `issuer`: The expected issuer (`iss`) claim in the JWT.
- `audience`: The expected audience (`aud`) claim in the JWT.
- `key_id` *(static mode)*: The key identifier (`kid`) used to select the key for verifying the JWT signature.
- `key` *(static mode)*: The key used to verify the JWT signature. This can be a PEM-encoded public key for asymmetric algorithms, or a shared key for symmetric algorithms.
- `jwks_uri` *(JWKS mode)*: The HTTP(S) URL of the issuer's JWKS document. The signing key is selected by the token's `kid`.

The replicator enforces an explicit algorithm allowlist when verifying signatures (defense-in-depth against algorithm-confusion attacks): PEM public keys and JWKS-resolved keys are restricted to `RS256`, while static symmetric keys permit the HMAC family (`HS256`, `HS384`, `HS512`).

### Examples

An authentication provider using a static RSA public key:

```json
{
    "provider": "example-rsa",
    "issuer": "https://example.com",
    "audience": "my-replicator",
    "key_id": "WVoKvLhSUl8cJRNGo6pKUUvia8Q",
	"key": "-----BEGIN PUBLIC KEY-----\nMIIBI...DAQAB\n-----END PUBLIC KEY-----"
}
```

An authentication provider that resolves keys from a JWKS endpoint (supports RS256 key rotation):

```json
{
    "provider": "example-jwks",
    "issuer": "https://example.com",
    "audience": "my-replicator",
    "jwks_uri": "https://example.com/.well-known/jwks.json"
}
```

### Allow Anonymous Access

To allow anonymous access, create an empty `allow-anonymous` file in the authentication directory.

```bash
touch /var/lib/replicator/authentication/allow-anonymous
```

A user will be permitted to access the replicator without a bearer token if the `allow-anonymous` file is present. Authorization and distribution rules will still apply. The user will only be able to write facts with the `any` authorization rule, and can only read feeds shared with `everyone`.

Anonymous access applies only to a request with no `Authorization` header. A request whose header is present but is not a valid bearer credential is answered `401`, whether or not the marker file is present. If a proxy in front of the replicator uses another scheme, such as Basic authentication, configure it to remove the header before it forwards the request.

### Authentication Responses

A rejected request distinguishes a problem with the token from a problem on the replicator's side, so that a client knows whether to re-authenticate or to retry.

| Status | Body | Meaning |
|---|---|---|
| `401 Unauthorized` | `No token` | No `Authorization` header was sent, and anonymous access is not allowed. Or the header is not a bearer credential, such as `Basic …`. |
| `401 Unauthorized` | `The access token is malformed` | The token is missing after `Bearer`, or cannot be decoded. |
| `401 Unauthorized` | `The access token names no subject` | The token has no `sub` claim. |
| `401 Unauthorized` | `The access token's issuer is not trusted` | No configured provider has the token's `iss`. |
| `401 Unauthorized` | `The access token's audience is not this replicator` | No configured provider with that issuer has the token's `aud`. |
| `401 Unauthorized` | `The access token's signing key is unknown` | The token has no `kid`, or no configured provider publishes it. |
| `401 Unauthorized` | `The access token has expired` | The token's `exp` has passed. Get a new token. |
| `401 Unauthorized` | `The access token is not yet valid` | The token's `nbf` is in the future. |
| `401 Unauthorized` | `The access token's signature does not verify` | The signature or its algorithm is wrong for the provider's key. |
| `503 Service Unavailable` | `Authentication provider unavailable` | A `jwks_uri` endpoint could not be reached, so the token could be neither proven nor disproven. |

Every one of these bodies is plain text, sent as `Content-Type: text/plain` with `X-Content-Type-Options: nosniff`.

Every `401` in the table carries a `WWW-Authenticate` challenge that names the realm set by `JINAGA_AUTHENTICATION_REALM`. A `No token` response carries the realm alone. The others add the `invalid_token` error code of RFC 6750, and repeat the body as its description:

```http
WWW-Authenticate: Bearer realm="jinaga", error="invalid_token", error_description="The access token has expired"
```

The `503` carries a `Retry-After` header. It means the replicator could not reach the authority that publishes the signing keys — a network failure, a timeout, or a non-2xx response from the JWKS endpoint — not that the token is bad. A client should retry rather than discard an otherwise valid token. A `kid` that the JWKS endpoint answers for but does not publish is a genuine `401`, since the endpoint was reachable and gave a definitive answer.

## Security Policies

Policies determine who is authorized to write facts, and to whom to distribute facts.
They also determine the conditions under which to purge facts.
Authorization, distribution, and purge rules are defined in policy files.

### Policy Files

Policy files have three sections:

- **authorization**: Who is authorized to write facts.
- **distribution**: To whom to distribute facts.
- **purge**: Conditions under which to purge facts.
- **content**: Which fact types carry an uploaded object, and what the object may be. See [Content](#content).

Here is an example policy file:

```
authorization {
    (post: Blog.Post) {
        creator: Jinaga.User [
            creator = post->site: Blog.Site->creator: Jinaga.User
        ]
    } => creator
    (deleted: Blog.Post.Deleted) {
        creator: Jinaga.User [
            creator = deleted->post: Blog.Post->site: Blog.Site->creator: Jinaga.User
        ]
    } => creator
}
distribution {
    share (user: Jinaga.User) {
        name: Blog.User.Name [
            name->user: Jinaga.User = user
            !E {
                next: Blog.User.Name [
                    next->prior: Blog.User.Name = name
                ]
            }
        ]
    } => name
    with (user: Jinaga.User) {
        self: Jinaga.User [
            self = user
        ]
    } => self
}
purge {
    (post: Blog.Post) {
        deleted: Blog.Post.Deleted [
            deleted->post: Blog.Post = post
        ]
    } => deleted
}
```

You can produce a policy file from .NET using the `dotnet jinaga` command line tool, or from JavaScript using the `jinaga` package.

An authorization rule that can never pass is refused when the policy file is loaded. A rule runs before the fact it authorizes is saved, so a rule that walks to successors of that fact, or that reads a predecessor of it inside a negative existential condition, finds nothing and would refuse every write. Since `jinaga` 6.14, such a rule fails with an `AuthorizationRuleError` naming the label, and the replicator fails initialization. A policy file that loaded under an earlier replicator may therefore fail after an upgrade. Rewrite the rule to walk the fact's predecessors before its first successor join.

### Content

A fact can name a large object, such as a document or an image, by its hash. The object itself is uploaded separately and stored on the replicator's disk, so the fact stays small. A `content` section in a policy file declares which fact types carry an object:

```
content {
    Blog.Image {
        hash contentHash
        maxBytes 5242880
        mediaType field contentType in "image/jpeg", "image/png"
    }
}
```

- `hash` names the field that holds the object's hash (a base64 SHA-512 digest).
- `maxBytes` is the largest object the replicator accepts for that type.
- `mediaType` is optional. Write `mediaType "application/pdf"` for one fixed type, `mediaType field contentType` for a type the fact states, or add `in "image/jpeg", "image/png"` to limit that field. With no clause, any type is accepted and served as `application/octet-stream`. The `mediaTypes` clause of earlier versions is gone: a policy file that still has one fails to load, and the log names the replacement.

Every declared type needs an authorization rule, because a fact nobody may create can carry no object. A policy that declares one without a rule fails initialization.

A client uploads an object with `PUT /jinaga/content/{factType}/{factHash}`, after the fact is saved. The replicator checks the bytes against the hash in the fact, the declared size and the declared media type, and stores them. Uploading the same object again is answered without storing it twice.

A reader downloads the object with `POST /jinaga/content/{factType}/{factHash}/read`. The body is `text/plain`: a specification, with its starting facts, that leads to the fact, in the same format as a request to `/feeds`. The replicator returns the object if the distribution rules share that specification with the reader and its results include the fact. A single byte `Range` is supported. Otherwise it answers `400` for a specification it cannot use, `401` for an anonymous reader whom a login might allow, `403` for a reader whom the rules refuse, and `404` when no object is stored for the fact. Each refusal is logged at `warn`.

The routes are mounted when the policy has a `content` section and `JINAGA_CONTENT` names a directory. The image sets `JINAGA_CONTENT=/var/lib/replicator/content` and declares it a volume, so mount a volume there to keep the objects. The object store publishes with hard links, so the volume must be on a filesystem that supports them. A local Docker volume does; some network mounts do not. Unset or empty `JINAGA_CONTENT` leaves the content routes off, and a policy's `content` section then has no effect. A policy reload rebuilds the routes from the new declarations.

### Mounting Policy Files

To run a replicator with security policies, mount a directory containing your policy files to the container's `/var/lib/replicator/policies` directory as read-only:

```bash
docker run -d --name my-replicator -p8080:8080 -v /path/to/your/policies:/var/lib/replicator/policies:ro jinaga/jinaga-replicator
```

Replace `/path/to/your/policies` with the path to the directory on your host machine that contains your policy files.

### No Security Policies

To run a replicator with no security policies, create an empty `no-security-policies` file in the policy directory.

```bash
touch /var/lib/replicator/policies/no-security-policies
```

This file opts-in to running the replicator with no security policies.
If the file is not present, the replicator will exit with an error message indicating that no security policies are found.

The image `jinaga/jinaga-replicator-no-security-policies` is a variant of the Jinaga Replicator image that does not run any security policies.
It includes a `no-security-policies` file in the `/var/lib/replicator/policies` directory.

## Upstream Replicators

The Jinaga Replicator can be configured to connect to upstream replicators using environment variables. Each upstream replicator's base URL is specified using a numbered environment variable.

### Environment Variable Naming Convention

Each environment variable must follow the format:
`REPLICATOR_UPSTREAM_<N>`
where `<N>` is a positive integer starting from 1, representing the order of the upstream replicator in the list.

### Value Format

The value of each environment variable must be a valid base URL, using either the `http` or `https` scheme.
Examples:
`http://replicator1.example.com`
`https://replicator2.example.com`

### Example Configuration

To configure a container with two upstream replicators:

```shell
docker run \
  -e REPLICATOR_UPSTREAM_1=https://replicator1.example.com \
  -e REPLICATOR_UPSTREAM_2=https://replicator2.example.com \
  jinaga/jinaga-replicator
```

Replication between replicators is pull-only. A replicator loads facts from its upstreams through its [subscription files](#subscription-files). It does not push the facts saved to it upstream, so a fact written to a downstream replicator stays there unless the upstream subscribes to it.

### When an upstream rejects a subscription

A request to an upstream replicator is retried only when the status can succeed on a second attempt — `5xx`, `408`, and `429`. Every other `4xx` is deterministic, so it fails immediately rather than being retried indefinitely.

The two cases are logged differently, because they need different things from an operator:

- **Retryable** — logged as a warning with the upstream's status and reason, for example `Error running subscription, status 503: initialization failed`. The upstream is starting up or degraded; the subscription loads on its own once it recovers.
- **Not retryable** — logged as an error naming the status and the upstream's explanation, for example `Subscription rejected by the upstream replicator with status 401: No token.` The subscription will not load until the cause is fixed — typically a missing or rejected token, or a distribution rule upstream that does not share the feed.

## Subscription Files

Subscription files define the facts that a client is interested in receiving updates for. These files are used to configure the replicator to subscribe for updates from upstream replicators.

### Subscription File Structure

Each subscription file should have the following structure:

```
subscription {
    let variable: Fact.Type = {
        // Initial fact details
    }

    (variable: Fact.Type) {
        // Specification details
    }
}
```

### Example

Here is an example of a subscription file:

```
subscription {
    let creator: Jinaga.User = {
        publicKey: "--- FAKE PUBLIC KEY ---"
    }

    (creator: Jinaga.User) {
        site: Blog.Site [
            site->creator: Jinaga.User = creator
        ]
    }
}
```

### Mounting Subscription Files

To run a replicator with subscription files, mount a directory containing your subscription files to the container's `/var/lib/replicator/subscriptions` directory as read-only:

```bash
docker run -d --name my-replicator -p8080:8080 -v /path/to/your/subscriptions:/var/lib/replicator/subscriptions:ro jinaga/jinaga-replicator
```

Replace `/path/to/your/subscriptions` with the path to the directory on your host machine that contains your subscription files.

## Health and Readiness

The Jinaga Replicator exposes two unauthenticated endpoints for use by container runtimes and orchestrators. They follow the standard [liveness versus readiness](https://kubernetes.io/docs/concepts/workloads/pods/probes/) distinction: liveness decides whether to restart the container, while readiness decides whether to route traffic to it.

### `GET /health` — Liveness

Reports that the replicator process is alive and able to serve HTTP. It intentionally performs **no** dependency checks, so a transient PostgreSQL outage never causes the container to be restarted. It responds immediately, even while the replicator is still initializing.

```
HTTP/1.1 200 OK
Content-Type: application/json

{ "status": "ok" }
```

Use this endpoint for a container runtime health check (Docker `HEALTHCHECK`) or a Kubernetes liveness probe. It answers while the database schema is being upgraded, so a long upgrade does not get the container restarted.

### `GET /ready` — Readiness

Reports whether the replicator can serve traffic right now. It returns `503 Service Unavailable` until initialization has completed, and thereafter verifies that PostgreSQL is reachable on every probe.

Ready:

```
HTTP/1.1 200 OK
Content-Type: application/json

{ "status": "ready" }
```

Not ready — the `reason` distinguishes five cases. While the container is upgrading the database schema, which on a large data folder can take a while (see [Database upgrades](#database-upgrades)):

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{ "status": "not ready", "reason": "database setup" }
```

While the replicator is still starting up:

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{ "status": "not ready", "reason": "initializing" }
```

While the replicator waits for a database it can use. Either PostgreSQL does not answer, or the database lacks something this version needs, such as an external database that has not been upgraded. The container log says which. The replicator checks again every 5 seconds, and starts serving without a restart once the database is ready:

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{ "status": "not ready", "reason": "database not ready" }
```

When initialization failed and will not be retried — a failed upgrade of the image's database, a malformed `.policy` or `.provider` file, a missing configuration directory, an unusable PostgreSQL connection string, an invalid `LOG_LEVEL`, `JINAGA_MAX_SAVE_LINE_BYTES`, `JINAGA_FEED_LOG`, `JINAGA_AUTHENTICATION_REALM` or `POSTGRES_*` pool variable, or a specification that the parser refuses. The replicator will stay in this state until it is reconfigured and restarted; the cause is written to the container log:

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{ "status": "not ready", "reason": "initialization failed" }
```

Once initialized, when PostgreSQL cannot be reached:

```
HTTP/1.1 503 Service Unavailable
Content-Type: application/json

{ "status": "not ready", "reason": "database unavailable" }
```

Use this endpoint for a Kubernetes readiness probe or a load balancer health check.

### `/jinaga/*` before the replicator is ready

The `/jinaga` routes are mounted as soon as the server starts listening, before initialization has had a chance to succeed or fail. Until the replicator is serving, they answer `503 Service Unavailable` with a `Retry-After` header and the same body `/ready` reports:

```
HTTP/1.1 503 Service Unavailable
Retry-After: 5
Content-Type: application/json

{ "status": "not ready", "reason": "initialization failed" }
```

This is deliberate: a `404` here would be indistinguishable from a URL typo or a routing misconfiguration, leaving a caller to debug their own request when the replicator is the thing that is broken. A `404` from a replicator therefore always means the route does not exist, never that the replicator is not ready.

### Stopping the container

`docker stop` (SIGTERM) stops the replicator and then PostgreSQL, with a fast shutdown, and the container exits with status `0`. Before 4.0 the container ignored SIGTERM and was killed when the stop timeout expired, so PostgreSQL recovered its write-ahead log on the next start. If either process exits on its own, the container stops the other and exits with that status, so a restart policy can act on it.

### Container health check

The published Docker image declares a `HEALTHCHECK` that probes `/health` on the configured `PORT`. Kubernetes deployments should additionally configure a readiness probe against `/ready`:

```yaml
livenessProbe:
  httpGet:
    path: /health
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 30
readinessProbe:
  httpGet:
    path: /ready
    port: 8080
  initialDelaySeconds: 5
  periodSeconds: 10
```

## Database upgrades

A new version of the replicator may need a newer database schema. The container upgrades the image's own database each time it starts, so an upgrade is: stop the old container, and start the new image with the same data folder.

- **Keep the data folder in a named volume or a host folder,** mounted at `/var/lib/postgresql/data`. Without one, a new container starts with an empty database.
- **Back it up first.** Stop the container and copy the data folder.
- **Wait for `/ready`.** It reports `database setup` during the upgrade. On a large database, the first start of a new version can take longer.

```bash
docker stop my-replicator && docker rm my-replicator
docker run -d --name my-replicator -p 8080:8080 \
  -v my-replicator-data:/var/lib/postgresql/data \
  jinaga/jinaga-replicator:<new version>
```

The upgrade applies `jinaga-server`'s `setup.sql` and `grant.sql` in one transaction. Running it again changes nothing. If it fails, the schema stays as it was, the cause is in the container log, and `/ready` answers `initialization failed`. The replicator does not serve in that state, because a newer version may refuse every save on an older schema. Fix the cause and restart the container.

### External databases

If `JINAGA_POSTGRESQL` names another server, the container cannot upgrade it. `/ready` answers `database not ready` until you do. Take both scripts from the image you are upgrading to, and run them as the owner of the tables:

```bash
docker cp my-replicator:/replicator/node_modules/jinaga-server/setup.sql .
docker cp my-replicator:/replicator/node_modules/jinaga-server/grant.sql .
psql "<owner's connection string>" -1 -v ON_ERROR_STOP=1 \
  -v app_user=<the replicator's database user> -f setup.sql -f grant.sql
```

The replicator starts serving within a few seconds, without a restart.

## Upgrading from 4.3 to 5.0

Version 5.0 upgrades `jinaga` to 8.0 and `jinaga-server` to 5.0. The database schema does not change. It is a major version because some policy files that 4.3 loaded are now refused.

**Load your policy files with this version before you deploy it.** Start the new image with copies of your policy and authentication folders, and an empty data folder. If `/ready` answers `ready`, they load. If it answers `initialization failed`, the container log names the file and the reason.

- **An authorization rule must select a `Jinaga.User` or a `Jinaga.Device`.** A policy file with a rule that selects any other type fails to load. Most of these rules admitted nobody. One kind did work: a rule that selects your own fact type whose only field is `publicKey`. Continue such a rule from that fact to the user or device it should admit. The log names the label and its type. With `JINAGA_POLICIES_WATCH`, a changed file that has such a rule is not applied, and the rules already loaded stay in force.
- **An `Authorization` header that is not a bearer credential is answered `401`,** even where anonymous access is allowed. It used to be ignored, so the request was served as anonymous. If a proxy in front of the replicator uses another scheme, configure it to remove the header.
- **The text of a `401` for a bad token has changed.** Each cause now has its own message, such as `The access token has expired`. A client that matches the old text, such as `Invalid signature`, must change. `No token` is the same. See [Authentication Responses](#authentication-responses).
- **`POST /jinaga/feeds` answers `400` when text follows the specification.** The extra text used to be ignored, so a body with two specifications registered only the first. Trailing whitespace is still allowed.
- **A feed stream sends a blank line every 30 seconds.** The Jinaga clients for JavaScript (since 5.7) and .NET skip blank lines. If you read the stream with your own code, skip them too.
- **OpenTelemetry collects less by default.** Only `http` is instrumented, so there are no spans for database statements, no route in the name of a request span, and no `db.client.*` metrics. Set `OTEL_NODE_ENABLED_INSTRUMENTATIONS=http,pg,express` to restore them. Metrics are exported every 15 seconds rather than every second; `OTEL_METRIC_EXPORT_INTERVAL` changes that. The `*_duration` metrics no longer have a `data` attribute, so a dashboard that groups by it loses that breakdown.

To roll back, start the 4.3 image on the same data folder.

## Upgrading from 4.2 to 4.3

Version 4.3 upgrades `jinaga` to 7.0.2 and `jinaga-server` to 4.2. The database schema does not change. Check these before you upgrade:

- **`POST /jinaga/read` refuses a very large result.** If any one statement of a read returns more than 100,000 rows, the read is answered `413`. Nothing is truncated. Narrow the specification or read it as a feed. The replicator has no setting for this limit. Feeds and saves are not limited.
- **An anonymous `/read` that a login might allow is answered `401`,** not `403`. A logged-in reader whom the rules refuse still gets `403`.
- **A `Jinaga.User` or `Jinaga.Device` fact stands for its key only if the key is all it holds.** An authorization rule no longer admits a caller through a fact that has another field or a predecessor. Facts returned by `login()` already have the right shape.
- **A policy with a `content` section now serves downloads too.** The route is mounted wherever uploads already were, and the distribution rules decide who can download. See [Content](#content).

To roll back, start the 4.2 image on the same data folder.

## Upgrading from 4.1 to 4.2

Version 4.2 upgrades `jinaga-server` to 4.1, which adds to the database schema.

- **The image's own database is upgraded on start.** See [Database upgrades](#database-upgrades).
- **Upgrade an external database yourself,** with the commands in [External databases](#external-databases). Until then the replicator reports `database not ready`.
- **A failed schema upgrade now keeps the replicator from serving.** Before, it started with the old schema. On this version every save would then fail.
- **`JINAGA_SKIP_DATABASE_SETUP` needs both scripts.** If you set it, run `setup.sql` and `grant.sql` yourself.
- **A signature that does not verify is answered `400`,** not `403`.
- **A feed log is available,** and off by default. See [Feed log](#feed-log).

To roll back, start the 4.1 image on the same data folder. It serves and saves on the upgraded schema.

## Upgrading from 4.0 to 4.1

Version 4.1 upgrades `jinaga` to 7.0 and `jinaga-server` to 4.0, and mounts the content routes. No database migration is needed. Check these before you upgrade:

- **`mediaTypes` is gone from content declarations.** A policy file whose `content` section still has a `mediaTypes` line fails to load. See [Content](#content) for the replacement. Before this version a `content` section had no effect, so a file that has one was never exercised.
- **More distribution rules load.** `jinaga` 7 accepts a distribution rule when jinaga-spec's `Rule.check` does, including rules whose feeds are disconnected or products, which 4.0 refused with `initialization failed`. A rule that loads is enforced. A subscription file with a disconnected specification is still refused.
- **A policy with a `content` section mounts routes.** With the image's default `JINAGA_CONTENT`, a policy that declares content serves `PUT /jinaga/content/{factType}/{factHash}`. Mount a volume at `/var/lib/replicator/content` to keep the objects. Set `JINAGA_CONTENT` to an empty value to leave the routes off.
- **Clients on `jinaga` 7 treat a 403 as final.** A client that registers for a feed and is refused no longer waits for the refusal to change. This is a change in the client library, so it reaches an application when that application moves to `jinaga` 7, whatever the replicator version.
- **The image's PostgreSQL listens on its unix socket only.** The replicator connects through it, and the baked-in passwords `adminpw` and `replpw` are gone. A container that connected to the image's PostgreSQL over TCP must now set `JINAGA_POSTGRES_LISTEN_ADDRESSES` and give passwords. See [Database access](#database-access).
- **Content writes are logged.** Each upload writes one line naming the user, the content key and the answer. Refusals are logged at `warn`.

There is no read route for content in this version, so an uploaded object cannot yet be fetched.

## Upgrading from 3.x to 4.0

Version 4.0 upgrades `jinaga` to 6.17 and `jinaga-server` to 3.9. Most of what changes is fixed behaviour, but four things need your attention: some policy and subscription files that 3.x loaded are now refused, the database schema gains a constraint, facts over 1 MiB are refused, and some feeds are read again from the start.

### What changes

- **Refused specifications.** The parser now refuses a disconnected specification (two parts that no condition joins) and one whose feeds would be a product of two chains. A `.policy` or `.subscription` file that contains one makes initialization fail: `/ready` answers `initialization failed`, and the log names the specification and its parts. In requests, `/read` and `/feeds` answer `400` where 3.x returned an empty result or a cross product. Check your files before you upgrade, as described below.
- **Edge order.** Every link from a fact to its predecessor should run from a lower fact id to a higher one. 4.0 saves facts in that order, and the schema now records it as the constraint `ck_edge_successor_after_predecessor`. A database written by 3.x may hold links that run the other way, because 3.x stored a batch in the order it arrived. Nothing is wrong with those facts, but while they exist the server cannot use a faster form of feed query, and it says so in the log.
- **Save line limit.** A graph-format save carrying a fact over 1 MiB is refused with `413`. See `JINAGA_MAX_SAVE_LINE_BYTES`.
- **Feed hashes.** Feeds of specifications that repeat a label, or that restore a fact through more than one negative condition, get new hashes. Clients and downstream replicators read those feeds once from the start, and then continue as before. Downstream replicators also now receive facts that 3.x missed for such specifications.
- **Saves are serialized.** Saves that insert facts now take a database lock, so that a reader paging a feed never skips a fact that commits late. Throughput of concurrent writers is lower.
- **Clean shutdown.** The container now stops cleanly on `docker stop`. See [Stopping the container](#stopping-the-container).

Do not run a 3.x replicator and a 4.0 replicator against the same database at the same time.

### Before you upgrade

1. **Check your policy and subscription files with 4.0.** Start a throwaway 4.0 container with your files mounted and no data folder, and ask whether it is ready:

   ```bash
   docker run -d --rm --name replicator-check -p 18080:8080 \
     -v /path/to/your/policies:/var/lib/replicator/policies:ro \
     -v /path/to/your/subscriptions:/var/lib/replicator/subscriptions:ro \
     -v /path/to/your/authentication:/var/lib/replicator/authentication:ro \
     jinaga/jinaga-replicator:4.0
   sleep 15; curl -s localhost:18080/ready; docker logs replicator-check 2>&1 | grep -A3 "Error"
   docker stop replicator-check
   ```

   `{"status":"ready"}` means every file loads. Otherwise the log names the file and the specification. The usual fix for a disconnected specification is to join its parts with a condition, or to split it into child specifications under a root with no matches, as the error message suggests.

2. **Look for facts over the save line limit.** Facts already stored are still served, but a client or replicator that sends one again is refused. This query reads every fact, so run it at a quiet time:

   ```bash
   docker exec my-replicator psql -U postgres -d replicator -Atc \
     "select count(*), max(octet_length((data->'fields')::text)) from fact where octet_length((data->'fields')::text) > 1048576"
   ```

   If the count is not zero, set `JINAGA_MAX_SAVE_LINE_BYTES` above the maximum.

3. **Back up the data folder.** Stop the container and copy the folder mounted at `/var/lib/postgresql/data`.

### Upgrade

Start the 4.0 image with the same mounts and environment. On start, the container brings PostgreSQL up and applies `jinaga-server`'s `setup.sql` before the replicator opens the database. `/health` answers throughout, and `/ready` reports `database setup` until it is done. The log shows:

```
Database setup: applying /replicator/node_modules/jinaga-server/setup.sql and grant.sql to replicator.
Database setup: complete.
```

The setup runs on every start, and does nothing once the schema is up to date. The first time, it adds the edge-order constraint, which takes an exclusive lock on the `edge` table while it scans it, so the first start on a large data folder takes longer. If it fails, see [Database upgrades](#database-upgrades).

A database created by 4.0 starts with the constraint in force. A database written by 3.x may log this warning when the first feed is read:

```
The public.edge constraint ck_edge_successor_after_predecessor is not validated, and N edges run from a higher fact id to a lower one, so feed pages keep their redundant bounds. Run repair-edge-order.sql to restore the order, which also validates the constraint.
```

The replicator serves correctly in this state. Repair the order when you can schedule it.

If your replicator uses an external database (`JINAGA_POSTGRESQL` names another server), the container cannot upgrade it. See [External databases](#external-databases).

### Repair the edge order

The repair gives each fact that is out of order, and every fact beneath it, a new id above the current highest. Ids only move up, so a client already paging a feed misses nothing; it receives the moved facts again, which is harmless, because clients recognize facts by hash. It runs in one transaction: if it fails, nothing changes. Running it again moves nothing.

While it runs, the repair locks the fact tables, so every read, feed and save on the replicator waits for it. `/ready` still answers `200` during the repair, so requests hang rather than fail. Its duration grows with the number of facts it moves, and one out-of-order fact near the root of a graph moves everything beneath it.

1. **Measure it on a copy.** Copy the data folder, start a second container on the copy on another port, and time the repair there (step 3, with the second container's name).
2. **Choose a maintenance window, and back up the data folder.**
3. **Run the repair** in the running container:

   ```bash
   docker exec my-replicator psql -v ON_ERROR_STOP=1 -U postgres -d replicator \
     -f /replicator/node_modules/jinaga-server/repair-edge-order.sql
   ```

   It ends with `COMMIT` when it succeeds.
4. **Check that the constraint is in force:**

   ```bash
   docker exec my-replicator psql -U postgres -d replicator -Atc \
     "select convalidated from pg_constraint where conname = 'ck_edge_successor_after_predecessor'"
   ```

   This prints `t`.
5. **Restart the replicator:** `docker restart my-replicator`. The server reads the constraint once, the first time it serves a feed, so it uses the faster query only after a restart. After the restart, the warning no longer appears.

### Rolling back

A 3.x replicator starts on a data folder that 4.0 has upgraded, repaired or not, and serves the same facts. It accepts saves from Jinaga clients, which send predecessors first. But it answers `500` to a save it would store out of order, because the new constraint refuses it. To roll back fully, drop the constraint:

```bash
docker exec my-replicator psql -U postgres -d replicator -c \
  "ALTER TABLE public.edge DROP CONSTRAINT ck_edge_successor_after_predecessor"
```

The ids the repair moved stay as they are, which 3.x does not mind.

## Configuration

The Jinaga Replicator can be configured using environment variables. Below are the available configuration options:

### Environment Variables

- `PORT`: The port on which the replicator will listen. Default is `8080`.
- `JINAGA_POSTGRESQL`: The PostgreSQL connection string. Default is the image's own database over its unix socket, `postgresql://repl@localhost/replicator?host=%2Fvar%2Frun%2Fpostgresql`, which carries no password. See [Database access](#database-access).
- `JINAGA_POLICIES`: The path to the directory where the replicator will look for policy files. Default is `policies`.
- `JINAGA_POLICIES_WATCH`: Set to `true` to hot-reload policy files without a restart. When enabled, each request cheaply checks (via `stat`) whether the `.policy` files or the `no-security-policies` marker under `JINAGA_POLICIES` have changed — added, edited, or removed — and, if so, rebuilds the rules in the background. Subsequent requests enforce the new rules while in-flight requests finish against the old ones. If a changed file fails to parse, the currently loaded rules are kept and the error is logged. Because it relies on `stat` rather than filesystem-change events, it works over network-mounted policy directories (SMB/NFS, e.g. Azure Files) where inotify-style events are not delivered, adds no background poll loop while idle, and is scale-to-zero friendly. Default is `false`.
- `JINAGA_AUTHENTICATION`: The path to the directory where the replicator will look for authentication provider files. Default is `authentication`.
- `JINAGA_AUTHENTICATION_REALM`: The realm named in the `WWW-Authenticate` challenge of a request that fails authentication. Default is `jinaga`. A value with a double quote, a backslash, a control character, or a character outside Latin-1 fails initialization. See [Authentication Responses](#authentication-responses). It does not yet apply to a `401` that a distribution rule causes, such as an anonymous `/read` that a login might allow: that challenge always names `jinaga`.
- `JINAGA_SUBSCRIPTIONS`: The path to the directory where the replicator will look for subscription files. Default is `subscriptions`.
- `JINAGA_CONTENT`: The directory where the replicator keeps uploaded content objects. The image sets it to `/var/lib/replicator/content`. When it is unset or empty, the content routes are not mounted. See [Content](#content).
- `JINAGA_POSTGRES_LISTEN_ADDRESSES`: Opens the image's PostgreSQL to TCP, for example `*`. Default is empty, which means the unix socket only. It is refused unless both passwords below are given. See [Database access](#database-access).
- `POSTGRES_PASSWORD` and `APP_PASSWORD`, or `POSTGRES_PASSWORD_FILE` and `APP_PASSWORD_FILE`: The passwords of the image's PostgreSQL superuser and application user. Needed only when `JINAGA_POSTGRES_LISTEN_ADDRESSES` is set. Otherwise a random password is generated for each on first start, and nothing uses it.
- `POSTGRES_POOL_MAX`: The maximum number of connections in each PostgreSQL pool the replicator opens. Default is `10`. Must be a whole number of at least `1`.
- `POSTGRES_IDLE_TIMEOUT_MILLIS`: How long, in milliseconds, an idle connection stays in the pool before it is closed. Default is `30000`. Must be a whole number of at least `0`.
- `POSTGRES_CONNECTION_TIMEOUT_MILLIS`: How long, in milliseconds, a request waits for a connection to come free before failing. Default is `0`, which waits forever. Must be a whole number of at least `0`.

  An invalid value for any of the three pool variables, such as `30s` or `POSTGRES_POOL_MAX=0`, fails initialization: the process stays up, `/health` answers 200, and `/ready` and `/jinaga` answer 503 with `"reason": "initialization failed"`. An unset or empty variable takes the default.
- `LOG_LEVEL`: The lowest severity that is logged: `debug`, `info`, `warn` or `error`. Default is `info`. An unset or empty value takes the default, and surrounding whitespace is ignored. Any other value, including a different case such as `DEBUG`, fails initialization the same way as an invalid pool variable, and the log names the value received and the accepted values. `debug` adds one line per listener, per match and per loop iteration. Use it to diagnose an incident, not for everyday operation, because it multiplies the size of the log. The level governs what the replicator logs to the console and to OpenTelemetry. Since 4.0 this includes `jinaga-server`'s stream lines, such as `Stream opened` and `Stream ended`, which earlier versions wrote straight to the console at every level.
- `JINAGA_MAX_SAVE_LINE_BYTES`: The largest line, in bytes, that a `POST /jinaga/save` in the graph format (`application/x-jinaga-graph-v1`, which the Jinaga client uses) may carry. A line holds one fact's fields, a public key or a signature, so in effect this is the largest fact the replicator accepts. A request with a longer line is refused with `413 Payload Too Large`, and nothing in it is saved. Default is `1048576` (1 MiB). Must be a whole number of at least `1`; any other value fails initialization.

  The default is lower than `jinaga-server`'s own (16 MiB) on purpose. Facts are replicated to every node and client they are shared with and can never be changed, so large content belongs in a content store, with only its hash in a fact. A request over 1 MB is already refused by nginx's default `client_max_body_size`, and the Jinaga client sizes its save batches to stay under it, so a larger fact would not reach most replicators anyway. A smaller limit also bounds the memory a single request can hold before it is refused. If your application does store larger facts, raise the limit, and set the same value on every replicator in the mesh: a fact that one node accepts and another refuses stays queued on the node that accepted it.
- `JINAGA_FEED_LOG`: Set to `true` to serve frequently read feeds from a feed log. Default is `false`. Any other value fails initialization. See [Feed log](#feed-log).
- `JINAGA_SKIP_DATABASE_SETUP`: Set to `true` to start without applying the database schema upgrade described in [Database upgrades](#database-upgrades). Default is `false`. Use it only if you run `setup.sql` and `grant.sql` yourself, for example in a maintenance window on a very large database. Until both have run, `/ready` answers `database not ready`.
- `OTEL_EXPORTER_OTLP_ENDPOINT`: The OpenTelemetry OTLP endpoint accepting gRPC. If not set, OpenTelemetry will not be enabled.
- `OTEL_SERVICE_NAME`: The OpenTelemetry service name. Default is `jinaga-replicator`.
- `OTEL_NODE_ENABLED_INSTRUMENTATIONS`: The libraries that OpenTelemetry instruments, as a comma-separated list. Default is `http`. It has an effect only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. The default leaves out spans for database statements, the route in a request span's name, and the `db.client.*` metrics. To turn those back on, at some cost to a busy replicator, set it to `http,pg,express`.
- `OTEL_METRIC_EXPORT_INTERVAL`: The time between metric exports, in milliseconds. Default is `15000`. It is read only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. An unset or empty value takes the default. Any other value that is not a whole number from 1 to 2147483647 stops the replicator at startup: the process exits, and the log names the variable and the value. Metrics recorded since the last export are sent when the replicator stops.

### Feed log

By default, each read of a feed runs a query over the facts. With `JINAGA_FEED_LOG=true`, the replicator keeps a log in PostgreSQL for each feed that is read often enough to repay the cost of keeping it, and serves that feed from its log. Clients see the same results.

Before you turn it on:

- **Writes cost more,** because each save also updates the logs it affects. Measure with your own load.
- **Only one replicator may use the database.** Two replicators with the feed log on refuse each other's saves. This matters when several replicators share an external database, and during a rolling deployment.
- **It does not work with `JINAGA_POLICIES_WATCH=true`.** A reload briefly runs two servers. With both set, `/ready` answers `initialization failed`.

You can turn it off again at any time by restarting without the variable.

If you turn the feed log on, roll back to a version before 4.2, and purge facts there, the old log still holds the purged facts. Clear its mark before you start 4.2 or later with the feed log on again. The replicator then rebuilds its logs from the facts:

```bash
docker exec my-replicator psql -U postgres -d replicator -c "UPDATE feed_log_mark SET high = NULL"
```

### Database access

The image runs its own PostgreSQL. Since 4.1 that PostgreSQL accepts connections on its unix socket only, and the replicator connects through the socket as the application user, which the image trusts there. No password protects the database, because there is no network path to it, and no password is baked into the image. Earlier versions set known passwords (`adminpw` for the superuser and `replpw` for the application user) and listened on TCP, so any container on the same Docker network, or a sidecar in the same Kubernetes pod, could connect as the superuser. A data folder written by an earlier version keeps those two passwords, but nothing can reach them over the network now.

To reach the image's PostgreSQL from another container, for example to take a backup, set `JINAGA_POSTGRES_LISTEN_ADDRESSES` and give both passwords:

```bash
docker run -d --name my-replicator -p8080:8080 \
  -e JINAGA_POSTGRES_LISTEN_ADDRESSES='*' \
  -e POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password \
  -e APP_PASSWORD_FILE=/run/secrets/app_password \
  jinaga/jinaga-replicator
```

The replicator refuses to start if the listen addresses are set without both passwords, so a published port is never protected by a password that anyone can read. The passwords take effect when the data folder is first created. On an existing data folder, change them with `ALTER ROLE`.

To use a PostgreSQL of your own instead, set `JINAGA_POSTGRESQL` to its connection string.

### Example Configuration

To run a replicator with custom configuration:

```bash
docker run -d --name my-replicator \
  -p 9090:9090 \
  -e PORT=9090 \
  -e JINAGA_POSTGRESQL=postgresql://custom:custompw@localhost:5432/customdb \
  -e JINAGA_POLICIES=/custom/policies/path \
  -e JINAGA_AUTHENTICATION=/custom/auth/path \
  -e JINAGA_SUBSCRIPTIONS=/custom/subscriptions/path \
  -e OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317 \
  -e OTEL_SERVICE_NAME=my-replicator \
  -v /path/to/your/policies:/custom/policies/path:ro \
  -v /path/to/your/authentication:/custom/auth/path:ro \
  -v /path/to/your/subscriptions:/custom/subscriptions/path:ro \
  jinaga/jinaga-replicator
```

This will start a replicator on port 9090 with custom PostgreSQL connection string, and custom paths for policies, authentication, and subscription files. It will mount the respective directories from the host machine. OpenTelemetry will be enabled with the specified OTLP endpoint.

## Using as a Base Image

To use this image as a base image and copy your policy, subscription, and authentication files into the respective directories, create a `Dockerfile` like this:

```dockerfile
FROM jinaga/jinaga-replicator

# Copy policy files into the /var/lib/replicator/policies directory
COPY *.policy /var/lib/replicator/policies/

# Copy subscription files into the /var/lib/replicator/subscriptions directory
COPY *.subscription /var/lib/replicator/subscriptions/

# Copy authentication files into the /var/lib/replicator/authentication directory
COPY *.provider /var/lib/replicator/authentication/

# Ensure the files have the correct permissions
RUN chmod -R 755 /var/lib/replicator/policies /var/lib/replicator/subscriptions /var/lib/replicator/authentication
```

Build the new Docker image:

```bash
docker build -t my-replicator-with-config .
```

This will create a new Docker image named `my-replicator-with-config` with the policy, subscription, and authentication files included.

You may choose to embed some configuration files into the image, and mount others from a host folder. For example, it may be useful to build an image containing the policy and subscription files, while mounting the authentication folder so that keys can be easily rotated.

To embed some files while mounting others of the same type, mount a child folder. For example, you may wish to embed some common policy files into your image, and then mount a host volume for custom policies. Mount the custom policy folder as a child of the parent that contains the common files.

## Build and Run

Build:

```bash
docker build . -t jinaga/jinaga-replicator:latest
```

Run:

```bash
docker run -d --name my-replicator -p8080:8080 jinaga/jinaga-replicator
```

## Release

To release a new version of Jinaga replicator, run the **Release** workflow from the Actions tab and choose the kind of release: `patch`, `minor` or `major`. It bumps the version in `package.json`, commits it, and pushes the commit and the `v` tag to the branch it ran on. Pushing the tag builds and publishes the Docker image. The workflow needs a `RELEASE_PAT` repository secret, so that the tag it pushes starts the image build.

```bash
gh workflow run release.yml --ref main -f release_type=minor
```

Run it from `main`. The bump is committed to the branch the workflow runs on, so a run from any other branch tags that branch.

To release by hand instead, do the same steps yourself.

```bash
git checkout main
git pull
npm version patch   # or minor, or major
git push --follow-tags
```

Choose the type by what the release changes. A fix that needs no operator action is a patch. A new feature that leaves existing configuration working is a minor release. A change that stops an existing policy, subscription, or setting from working is a major release. Before releasing, run the upgrade and feature harness in [`test/upgrade`](test/upgrade/README.md) against a release candidate.
