# Self-Hosted Control Plane & Python SDK

Run `gardit` as a centralized, VPC-hosted HTTP Control Plane (`@gardit/server`) with a live Web Dashboard, backed by your own PostgreSQL and Redis instances.

---

## 1. Quick Deployment Options

### Option A: Prebuilt Multi-Arch GHCR Docker Image

Multi-architecture images (`linux/amd64` and `linux/arm64`) ship on every release with `pg` and `ioredis` pre-installed:

```bash
docker pull ghcr.io/soltrix-studios/gardit:latest
docker run -p 8080:8080 \
  -e PORT=8080 \
  -e DATABASE_URL=postgres://user:pass@host:5432/gardit \
  -e GARDIT_ADMIN_PASSWORD=change-me-in-prod \
  ghcr.io/soltrix-studios/gardit:latest
```

### Option B: Docker Compose Demo Stack (Postgres + Redis + Control Plane)

```bash
docker compose -f docker/docker-compose.yml up
```

Then open `http://127.0.0.1:8080` in your browser and sign in with `GARDIT_ADMIN_PASSWORD` (default dev password in compose: `gardit-dev-admin`). Override all passwords and secrets before production deployment.

### Option C: npm CLI or Programmatic Embedding (`@gardit/server`)

```bash
npx @gardit/server
```

Or embed programmatically:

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

---

## 2. Server Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP listen port |
| `HOST` | `0.0.0.0` | Bind interface |
| `DATABASE_URL` | unset | PostgreSQL connection string (`PostgresStore` + auto-migration) |
| `REDIS_URL` | unset | Redis connection string (`RedisStore`; falls back to `MemoryStore` if neither DB URL is set) |
| `GARDIT_ADMIN_PASSWORD` | `gardit-dev-admin` | Bootstrap UI password for `POST /auth/login` (override in production) |
| `GARDIT_COOKIE_SECRET` | random dev secret | HMAC signing secret for Web UI session cookies |
| `GARDIT_KEY_PEPPER` | random dev pepper | Pepper for HMAC-SHA256 API key storage |
| `GARDIT_SECURE_COOKIE` | `"false"` | Set `"true"` behind HTTPS to attach the `Secure` cookie flag |
| `GARDIT_SIGNING_KEY_PEM` | unset | Optional Ed25519 private key PEM for signed receipts |
| `GARDIT_DEFAULT_PER_ACTION_USD` | `"500.00"` | Default single-action limit |
| `GARDIT_DEFAULT_AGENT_DAILY_USD` | `"2000.00"` | Default daily budget per `agent` |
| `GARDIT_DEFAULT_AGENT_DAILY_COUNT` | `500` | Default daily action count velocity per `agent` |
| `GARDIT_DEFAULT_APPROVAL_ABOVE_USD` | `"250.00"` | Threshold above which operator approval is required |
| `GARDIT_BOOTSTRAP_AGENT_KEY` | unset | Optional initial `grdt_agent_*` API key |
| `GARDIT_BOOTSTRAP_AGENT_ID` | `default-agent` | Server-bound `agentId` for `GARDIT_BOOTSTRAP_AGENT_KEY` |
| `GARDIT_BOOTSTRAP_ADMIN_KEY` | unset | Optional initial `grdt_admin_*` headless Bearer key |
| `GARDIT_METRICS_TOKEN` | unset | Optional Bearer token for `GET /metrics` scraping (otherwise requires Admin auth) |
| `GARDIT_WEBHOOK_URL` | unset | Comma-separated outbound webhook target URLs |
| `GARDIT_WEBHOOK_SECRET` | unset | Shared secret for HMAC-SHA256 webhook signatures |
| `GARDIT_WEBHOOK_EVENTS` | all 4 events | Comma-separated event filter (`approval.created`, `approval.decided`, `kill_switch.triggered`, `receipt.ambiguous`) |
| `GARDIT_WEBHOOK_ALLOW_INSECURE` | `"false"` | Set `"true"` to allow `http://` webhook targets for local dev (cloud metadata IPs remain blocked) |

---

## 3. Embedded Web Dashboard

Served directly from `GET /` with zero external CDN dependencies and `X-Frame-Options: DENY`:

- **Kill Switches:** Activate or clear `global`, `agent`, `rail`, and `merchant` kill switches in one click.
- **Approval Queue:** Inspect pending high-value intents and click Approve or Reject (single-use consumption).
- **Live Ledger & Audit:** Inspect real-time hash-chained receipts, verify chain integrity, and reconcile `AMBIGUOUS` timeouts.
- **Policies & API Keys:** Inspect/update limits (`PUT /v1/policies`), mint scoped `grdt_agent_*` or `grdt_admin_*` keys, and revoke compromised keys.

---

## 4. Control Plane HTTP API

| Method & Path | Scope | Description |
| --- | --- | --- |
| `GET /healthz` | Public | Returns `{ ok: true, service: "gardit-server", version: "0.2.0" }` |
| `GET /readyz` | Public | Runs live backing-store probe (`SELECT 1` / `PING`); returns `503 STORE_UNAVAILABLE` if unreachable |
| `GET /metrics` | Token / Admin | Prometheus text exposition (`gardit_authorizations_total`, `gardit_finalizations_total`, `gardit_webhook_deliveries_total`, etc.) |
| `GET /` | Public | Embedded zero-CDN Web Dashboard HTML |
| `POST /auth/login` | Public | Exchanges `adminPassword` for `HttpOnly` cookie + CSRF token |
| `POST /auth/logout` | UI Session | Clears session cookie |
| `GET /auth/me` | UI Session | Returns current authenticated session info |
| `POST /v1/authorize` | Agent / Admin | Atomic reservation, fact-binding, kill-switch & approval check (`200`, `202` pending approval, or `4xx`) |
| `POST /v1/settle` | Agent / Admin | Settles an active reservation with exact final amount |
| `POST /v1/release` | Agent / Admin | Releases an active reservation on deterministic pre-effect failure |
| `POST /v1/ambiguous` | Agent / Admin | Transitions reservation/idempotency key to `AMBIGUOUS` lock on timeout |
| `GET /v1/status` | Agent / Admin | Returns live bucket usage and active limits |
| `GET /v1/receipts` | Agent / Admin | Lists hash-chained audit receipts |
| `GET /v1/receipts/verify` | Agent / Admin | Verifies cryptographic receipt chain integrity |
| `GET / POST /v1/kill-switches` | Admin | Lists or toggles kill switches |
| `GET /v1/approvals` | Admin | Lists approval records (filterable by `?status=`) |
| `GET /v1/approvals/:id` | Agent / Admin | Checks status of an agent's own `approvalId` without deciding it |
| `POST /v1/approvals/:id/approve` | Admin | Approves a pending challenge (`actorId` audited) |
| `POST /v1/approvals/:id/reject` | Admin | Rejects a pending challenge (`actorId` audited) |
| `GET / PUT /v1/policies` | Admin | Inspects or updates runtime limits |
| `POST /v1/reconcile` | Admin | Manually resolves an `AMBIGUOUS` lock (`committed` or `released`) |
| `GET / POST /v1/keys` | Admin | Lists key metadata or mints new `grdt_agent_*` / `grdt_admin_*` keys |
| `DELETE /v1/keys/:id` | Admin | Revokes an API key |

### Quick HTTP Examples (`curl`)

Authorize and settle an agent spend intent:

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/authorize \
  -H "Authorization: Bearer grdt_agent_..." \
  -H "Content-Type: application/json" \
  -d '{
    "action": "stripe:refund",
    "rail": "stripe",
    "amount": { "currency": "USD", "microAmount": "25000000" },
    "recipient": "cus_alice_123",
    "idempotencyKey": "refund:inv_42",
    "dimensions": { "user": "cus_alice_123" }
  }'

curl -sS -X POST http://127.0.0.1:8080/v1/settle \
  -H "Authorization: Bearer grdt_agent_..." \
  -H "Content-Type: application/json" \
  -d '{ "reservationId": "res_..." }'
```

Toggle the global Emergency Kill Switch as admin:

```bash
curl -sS -X POST http://127.0.0.1:8080/v1/kill-switches \
  -H "Authorization: Bearer grdt_admin_..." \
  -H "Content-Type: application/json" \
  -d '{ "scope": "global", "active": true, "reason": "Incident response" }'
```

---

## 5. Outbound Signed Webhooks

`@gardit/server` dispatches asynchronous, non-blocking signed webhooks over HTTPS (`redirect: "error"`, 5s timeout, 3 bounded exponential retries, metadata-IP SSRF protection) for `approval.created`, `approval.decided`, `kill_switch.triggered`, and `receipt.ambiguous`:

- **Headers:** `X-Gardit-Event`, `X-Gardit-Delivery`, `X-Gardit-Timestamp`, `X-Gardit-Signature: t=<unix>,v1=<hex(HMAC-SHA256(secret, "${ts}.${rawBody}"))>`.
- **Redis-only notice:** When running `REDIS_URL` without `DATABASE_URL`, keys, policies, and capped receipts (`10,000`) persist in Redis (requires Redis AOF/RDB for restart durability; configure `DATABASE_URL` for unbounded PostgreSQL audit history).

---

## 6. Python SDK (`pip install gardit`)

The Python SDK ([`packages/sdk-python`](../packages/sdk-python/README.md)) connects Python AI agents (`FastMCP`, `LangGraph`, custom scripts) to the Control Plane over `httpx`:

```python
from gardit import AsyncGarditClient, GarditClient, usd

client = GarditClient(
    endpoint="http://127.0.0.1:8080",
    api_key="grdt_agent_...",
)

@client.guard(
    "stripe:refund",
    extract=lambda invoice_id, amount_usd: {
        "action": "stripe:refund",
        "rail": "stripe",
        "amount": usd(amount_usd),
        "idempotencyKey": f"refund:{invoice_id}",
        "dimensions": {"tool": "stripe:refund"},
    },
)
def refund_invoice(invoice_id: str, amount_usd: str) -> dict:
    return {"refunded": invoice_id, "amount_usd": amount_usd}
```

Full framework examples are available in [`packages/sdk-python/examples/fastmcp_refund.py`](../packages/sdk-python/examples/fastmcp_refund.py) and [`packages/sdk-python/examples/langgraph_approval.py`](../packages/sdk-python/examples/langgraph_approval.py).
