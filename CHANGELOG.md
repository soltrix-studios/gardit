# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-12-10

### Added
- **Control Plane Web Dashboard Redesign (`@gardit/server`):** Zero-CDN clearinghouse and circuit-breaker UI (`packages/server/src/ui.ts`) featuring Carbon (Dark, default) and Paper (Light) themes, a 4-cell live telemetry KPI strip, toggleable 5s auto-polling (`LIVE 5s`), a Global Master Circuit Breaker banner, Approval Queue status filters, Live Ledger filters and text search, click-to-copy IDs/hashes, and XSS-safe HTML escaping with delegated `data-action` handlers.
- **Receipt Attempted Amounts (`gardit`):** Added optional `requestedMicro` on `GarditReceipt` entries emitted for `APPROVAL_REQUIRED`, `DENIED_*`, `RELEASED`, and `AMBIGUOUS` decisions while keeping `reservedMicro` and `settledMicro` at `"0"` inside the verified SHA-256 hash chain.

### Changed
- **Dashboard Operator Ergonomics:**
  - Formatted microdollar values dynamically to 2 decimal places for standard fiat amounts (`$25.00 USD`, `200.00` cap) while preserving up to 6 decimals when sub-cent micropayments (`$0.0005 USD`) are present.
  - Surfaced attempted amounts (`$120.00 USD REQ`, `$250.00 USD REQ`) on `APPROVAL_REQUIRED` and `DENIED_*` ledger rows.
  - Added compact relative/ISO `TIME` columns to both the Approval Queue and Live Ledger & Audit tables.
  - Compacted `Actor / Recipient` into `actor -> recipient` lines omitting redundant `global:global` tags, tucking secondary dimensions behind clickable `+N` badges and hover tooltips.
  - Right-aligned `AMOUNT` columns with `tabular-nums` and contained all wide tables inside horizontally scrollable wrappers (`.table-wrap`).
- **Release CI Resilience:** Hardened `smoke-examples` in `.github/workflows/publish.yml` with `--prefer-online` and extended npm CDN propagation retries.

## [0.2.0] - 2026-12-09

### Added
- **Standalone 60-second Starters (`examples/`):**
  - `examples/stripe-refund-agent-ts`: Standalone TypeScript Stripe Test Mode refund agent with `MOCK_STRIPE=true` zero-key fallback, declarative `GARDIT_DEFAULT_*` Docker Compose policy, and 3-step Run & Break walkthrough.
  - `examples/langgraph-approval-py`: Standalone Python LangGraph 1.2.x `interrupt()` + `Command(resume=...)` and FastMCP starter with local HMAC-SHA256 webhook signature listener.
- **Stateless Multi-Replica Finalization:** Added `settleById`, `releaseById`, `markAmbiguousById`, and `getReservation()` across `MemoryStore`, `RedisStore` (`{gardit}:res_meta:*`), and `PostgresStore` with strict fail-closed cross-agent ownership checks (`403 AUTH_AGENT_MISMATCH`).
- **Versioned Postgres Migrations & Control Plane Persistence:** Advisory-locked `POSTGRES_MIGRATIONS` (`001_initial_ledger`, `002_reservation_metadata_and_control_plane`) plus `PostgresControlPlaneStateStore` and `RedisControlPlaneStateStore` for persistent API keys, policies, and hash-chained receipts across restarts.
- **Observability & Readiness:** Added `GET /readyz` (`200` / `503 STORE_UNAVAILABLE`) and auth-gated Prometheus `GET /metrics` (`GARDIT_METRICS_TOKEN` or Admin auth).
- **Non-Blocking Signed Outbound Webhooks:** Added `WebhookDispatcher` (`approval.created`, `approval.decided`, `kill_switch.triggered`, `receipt.ambiguous`) with `t=...,v1=...` HMAC-SHA256 signatures, `redactValue()` payload scrubbing, bounded queue + exponential backoff retries, SSRF metadata-IP/redirect protection, and `GARDIT_WEBHOOK_*` config.
- **Live Dockerized Chaos & E2E CI:** Added `tests/integration/redis-postgres-chaos.test.ts` (`integration-chaos` job against `postgres:16-alpine` & `redis:7-alpine`), PR example verification jobs (`example-stripe-ts`, `example-langgraph-py`), and post-release `smoke-examples` verification against published npm/PyPI/GHCR artifacts.

### Changed
- Relicensed the repository, all packages (`gardit`, `guardit`, `@gardit/server`, Python `gardit`), Docker image metadata, and starter examples from MIT to Apache-2.0.
- Improved `CHECK_03_PER_ACTION_CEILING` error messages to print formatted amounts with currency codes (e.g., `250.000000 USD`) instead of raw micro-integers.
- Decoupled `examples/*` from `pnpm-workspace.yaml` so `npx degit` users install directly from public registries.

## [0.1.2] - 2026-12-09

### Added
- Full documentation suite under [`docs/`](./docs/README.md) covering architecture, 11 fact-binding checks, Redis/Postgres stores, SDK adapters, and the Control Plane server & Python SDK.
- Changelog tracking in [`CHANGELOG.md`](./CHANGELOG.md).
- Automated multi-arch (`linux/amd64`, `linux/arm64`) GHCR Docker image publishing (`ghcr.io/soltrix-studios/gardit`) in `.github/workflows/publish.yml`.
- PyPI OIDC Trusted Publishing workflow job for the Python SDK (`pip install gardit`).
- Automated Soltrix Studios public repository metadata & history-preserving commit replay workflows.

### Changed
- Upgraded root [`README.md`](./README.md) and package READMEs (`gardit`, `@gardit/server`, `sdk-python`) with npm, PyPI, and GHCR Docker install guides and documentation links.
- Wired `homepage` (`https://gardit.soltrixstudios.com`) across npm and PyPI manifests and updated [`SECURITY.md`](./SECURITY.md) contact to `gardit@soltrixstudios.com`.
- Attributed public Soltrix Studios commits exclusively to `Soltrix Studios` while preserving original commit messages and timestamps.
- Standardized documentation typography across READMEs, package descriptions, Control Plane UI title, and inline code comments.
- Enabled `FROM --platform=$BUILDPLATFORM` native builder compilation in `docker/Dockerfile` and added the prebuilt `ghcr.io/soltrix-studios/gardit:latest` image reference in `docker/docker-compose.yml`.

## [0.1.1] - 2026-12-08

### Changed
- Aligned `gardit`, `guardit`, `@gardit/server`, and `sdk-python` (`gardit`) package manifests, CLI help banner, and `/healthz` service metadata on version `0.1.1`.
- Fixed CI workflow ordering to run `pnpm build` before `pnpm typecheck` on clean checkouts so workspace declaration files exist before cross-package typechecking.
- Fixed `docker/Dockerfile` runtime optional dependency installation (`pg` and `ioredis`) under `/app/packages` to avoid npm `workspace:*` resolution errors.

### Released
- Published `gardit@0.1.1`, `guardit@0.1.1`, and `@gardit/server@0.1.1` to npm via OIDC Trusted Publishing with build provenance.
- Published `gardit==0.1.1` to PyPI via OIDC Trusted Publishing.
- Published multi-arch `ghcr.io/soltrix-studios/gardit:0.1.1` / `v0.1.1` / `latest` container images to GitHub Container Registry.

## [0.1.0] - 2026-12-08

### Added
- **`gardit` core TypeScript engine (`packages/gardit`):** Zero-runtime-dependency firewall (`createGardit`, `createGarditClient`) with micro-unit (`10^-6` `bigint`) money arithmetic, mandatory reservation lease TTLs, 4-state idempotency (`IN_FLIGHT`, `COMMITTED`, `RELEASED`, `AMBIGUOUS`), pluggable `classifyError`, and hash-chained Ed25519 receipts (`gardit sim`, `gardit verify-receipts`).
- **11 deterministic fact-binding checks:** Recipient allowlists, split integrity, currency matching, per-action ceilings, quote freshness, challenge expiry, mandatory idempotency keys, origin pinning, rail downgrade protection, and canonical SHA-256 `intentHash` binding.
- **Storage backends:** `MemoryStore`, `RedisStore` (`gardit/redis` with zero dynamic Lua keys, `{gardit}` Cluster hash-tag prefix, and `<resId>:<amountMicro>` ZSET expiry reaping), and `PostgresStore` (`gardit/postgres` with normalized indexed ledger tables and deadlock-free sorted advisory locks).
- **Framework & payment adapters:** Subpath exports for `gardit/x402`, `gardit/mppx`, `gardit/claude`, `gardit/openai`, and `gardit/mcp`.
- **`guardit` package (`packages/guardit`):** Typo-safety redirect package re-exporting `gardit`.
- **`@gardit/server` (`packages/server`):** Self-hosted Control Plane HTTP API and zero-CDN Web UI (Kill Switches, Approval Queue, Live Ledger & Audit, Policies & API Keys) with server-side `agentId` key binding, HMAC-SHA256 hashed API keys, and `HttpOnly` + CSRF UI sessions.
- **Python SDK (`packages/sdk-python`):** Sync `GarditClient` and async `AsyncGarditClient` via `httpx`, rejecting raw `float`, preserving FastMCP/LangGraph signatures via `@functools.wraps`, and reporting network timeouts to `/v1/ambiguous`.
- **Deployment & verification:** `docker/Dockerfile`, `docker/docker-compose.yml`, 100-concurrency spend cap benchmark (`benchmarks/concurrency-100.ts`), and 31 unit/integration tests across core, stores, adapters, and Control Plane server.
