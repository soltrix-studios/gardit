# @gardit/server

[![npm](https://img.shields.io/npm/v/%40gardit%2Fserver?logo=npm)](https://www.npmjs.com/package/@gardit/server)
[![Docker](https://img.shields.io/badge/ghcr.io-soltrix--studios%2Fgardit-blue?logo=docker)](https://github.com/soltrix-studios/gardit/pkgs/container/gardit)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

Self-hosted Gardit Control Plane (HTTP API + embedded zero-CDN Web Dashboard) backed by PostgreSQL (`pg`) and Redis (`ioredis`), or in-process `MemoryStore` for local testing.

## Features

- **Kill Switches:** Atomic `global`, `agent`, `rail`, and `merchant` circuit breakers enforced inside `RESERVE_LUA` and Postgres transactions.
- **Human Approval Queue:** Single-use operator approvals (`HTTP 202` challenge resume) holding zero budget while `PENDING`.
- **Live Ledger & Cryptographic Audit:** Tamper-evident hash-chained receipts (`GET /v1/receipts/verify`) and manual `AMBIGUOUS` timeout reconciliation (`POST /v1/reconcile`).
- **API Key Isolation:** Server-side `agentId` enforcement on `grdt_agent_*` keys, HMAC-SHA256 hashed storage, and `HttpOnly` + `X-Gardit-CSRF` Web UI authentication.
- **Stateless Restart-Safe Control Plane:** Reservations, minted API keys, policy updates, and hash-chained receipts persist across restarts (`PostgresStore` schema migrations v1/v2 or `RedisStore`).
- **Observability & Outbound Signed Webhooks:** `/healthz`, `/readyz`, auth-gated Prometheus `/metrics`, and non-blocking HMAC-signed webhooks (`approval.created`, `approval.decided`, `kill_switch.triggered`, `receipt.ambiguous`).

## Quickstart

### 1. Prebuilt Multi-Arch GHCR Docker Image

```bash
docker pull ghcr.io/soltrix-studios/gardit:latest
docker run -p 8080:8080 \
  -e PORT=8080 \
  -e DATABASE_URL=postgres://user:pass@host:5432/gardit \
  -e GARDIT_ADMIN_PASSWORD=change-me-in-prod \
  ghcr.io/soltrix-studios/gardit:latest
```

### 2. Docker Compose Demo Stack

```bash
docker compose -f docker/docker-compose.yml up
```

### 3. npm CLI or Programmatic Usage

```bash
npx @gardit/server
```

```ts
import { createGarditServer } from "@gardit/server";
import { MemoryStore, usd } from "gardit";

const server = createGarditServer({
  store: new MemoryStore(),
  adminPassword: process.env.GARDIT_ADMIN_PASSWORD!,
  limits: { perAction: usd("500.00") },
});

await server.listen(8080, "127.0.0.1");
```

## Documentation

See the full [Control Plane & API Reference](https://github.com/soltrix-studios/gardit/blob/main/docs/control-plane.md) and [Changelog](https://github.com/soltrix-studios/gardit/blob/main/CHANGELOG.md).

## License

Apache-2.0
