# gardit

[![CI](https://github.com/soltrix-studios/gardit/actions/workflows/ci.yml/badge.svg)](https://github.com/soltrix-studios/gardit/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/gardit?logo=npm)](https://www.npmjs.com/package/gardit)
[![PyPI](https://img.shields.io/pypi/v/gardit?logo=pypi)](https://pypi.org/project/gardit/)
[![Docker](https://img.shields.io/badge/ghcr.io-soltrix--studios%2Fgardit-blue?logo=docker)](https://github.com/soltrix-studios/gardit/pkgs/container/gardit)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**Self-hosted Transaction & Spend Firewall for AI agents across Stripe/fiat tools, MCP servers, Claude/OpenAI SDKs, `mppx`, and `x402`.**

`gardit` runs either **in-process inside your TypeScript app** (zero runtime dependencies, zero network hops) or as a **self-hosted VPC Control Plane** (`@gardit/server` + TypeScript & Python SDKs) backed by PostgreSQL and Redis:

- **Atomic Reserve -> Execute -> Settle / Release:** Concurrency-safe `MemoryStore`, `RedisStore` (single atomic Lua `EVAL`), and `PostgresStore` (sorted deadlock-free advisory locks) with mandatory lease TTLs so crashed workers never permanently leak capacity.
- **Exact Micro-Unit Integer Math (`10^-6`):** `1 USD = 1_000_000n` (`bigint`). Stripe cents (`10^-2`) and USDC atomic units (`10^-6`) never collide or truncate to zero, while staying exact inside Redis Lua's 53-bit integer limit (`MAX_SAFE_REDIS_MICRO`, approx. `$9.0B`).
- **4-State Idempotency & Ambiguous Timeout Safety:** `IN_FLIGHT`, `COMMITTED`, `RELEASED`, and `AMBIGUOUS`. Network timeouts hold both the reservation and idempotency lock so blind retries cannot double-refund or double-pay.
- **11 Deterministic Fact-Binding Checks:** Inspired by *SoK: Trust Boundaries Between Agent Commerce Protocols and Crypto Wallets* (`arXiv:2612.03456v1`), validating recipient allowlists, splits sum/integrity, currency/asset match, per-action ceilings, quote freshness, expiry, origin pinning, rail downgrade protection, and canonical SHA-256 intent hashes.
- **Self-Hosted Control Plane & Emergency Kill Switch:** Embedded zero-CDN Web Dashboard with live ledger & receipt audit, atomic Kill Switches (`global`, `agent`, `rail`, `merchant`), single-use Human Approval Queue, and HMAC-SHA256 API keys.

---

## Trust Boundary (Read This First)

For crypto/wallet rails where private keys reside in-process, **`gardit` stops prompt-injection exploits, runaway spend loops, duplicate retries, and `payTo`/split substitutions. It is NOT a substitute for MPC or enclave key custody** (such as Privy, Fireblocks, Turnkey, or AWS Bedrock AgentCore). Deploy `gardit` in front of your policy intent *before* passing requests to an isolated signer.

---

## Install

### TypeScript / Node.js (`>=20`)

```bash
npm install gardit
```

Zero runtime dependencies. Includes optional peer integrations for `ioredis`, `pg`, `mppx`, `@x402/fetch`, `@anthropic-ai/claude-agent-sdk`, `@openai/agents`, and `@modelcontextprotocol/server`.

### Python (`>=3.10`, Control Plane SDK)

```bash
pip install gardit
```

### Self-Hosted Control Plane (GHCR Multi-Arch Docker or Compose)

```bash
docker pull ghcr.io/soltrix-studios/gardit:latest
```

Or launch Postgres + Redis + Control Plane in 60 seconds:

```bash
docker compose -f docker/docker-compose.yml up
```

Or run directly with npm:

```bash
npx @gardit/server
```

---

## Quickstart

### 1. Stripe / Fiat Action Guard (TypeScript)

```ts
import { createGardit, usd, usdCents } from "gardit";
import { RedisStore } from "gardit/redis";

const firewall = createGardit({
  store: new RedisStore(redis),
  limits: {
    perAction: usd("100.00"),
    buckets: [{ dimension: "user", window: "day", maxAmount: usd("500.00"), maxCount: 10 }],
  },
  factBinding: { requireRecipient: true, requireIdempotencyKey: true },
});

export const refundInvoice = firewall.guard(
  "stripe:refund",
  {
    extract: (a: { invoiceId: string; customerId: string; amountCents: number }) => ({
      action: "stripe:refund",
      rail: "stripe",
      amount: usdCents(a.amountCents),
      recipient: a.customerId,
      idempotencyKey: `refund:${a.invoiceId}`,
      dimensions: { user: a.customerId, tool: "stripe:refund", rail: "stripe" },
      facts: { invoiceId: a.invoiceId },
    }),
  },
  (a) => stripe.refunds.create({ charge: a.invoiceId, amount: a.amountCents }, { idempotencyKey: `refund:${a.invoiceId}` }),
);
```

### 2. Python Control Plane Guard (`FastMCP` / `LangGraph`)

```python
from gardit import GarditClient, usd

client = GarditClient(endpoint="http://127.0.0.1:8080", api_key="grdt_agent_...")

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

### 3. `mppx/client` (`Spend.Authorize`, no global `fetch` clobbering)

> **Note:** `Mppx.create()` patches `globalThis.fetch` by default when `polyfill` is omitted. Pass `polyfill: false` explicitly unless you intend global interception.

```ts
import { Mppx, tempo } from "mppx/client";
import { mppxAuthorize } from "gardit/mppx";

const mppx = Mppx.create({
  polyfill: false,
  methods: [tempo({ account })],
  authorize: mppxAuthorize(firewall, {
    dimensions: () => ({ agent: "procurement-bot", rail: "mppx" }),
  }),
});

const res = await mppx.fetch("https://api.vendor.com/paid-endpoint");
```

### 4. `@x402/fetch`

```ts
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { attachX402Guard } from "gardit/x402";

const client = new x402Client().register("eip155:8453", evmScheme);

attachX402Guard(client, firewall, {
  dimensions: () => ({ agent: "research-bot", rail: "x402" }),
  allowedPayTo: ["0xMerchantA..."],
});

const safeFetch = wrapFetchWithPayment(fetch, client);
```

### 5. `@anthropic-ai/claude-agent-sdk` (`PreToolUse`, fail-closed)

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { garditClaudeHook } from "gardit/claude";

const hooks = garditClaudeHook(firewall, {
  matcher: "^(mcp__stripe__|refund_|payout_)",
  extract: (input) => ({
    action: input.tool_name,
    rail: "claude-agent",
    amount: usdCents(Number(input.tool_input.amount_cents ?? 0)),
    recipient: String(input.tool_input.customer_id ?? ""),
    idempotencyKey: input.tool_use_id,
    dimensions: { agent: input.session_id, tool: input.tool_name },
  }),
});

for await (const msg of query({ prompt: "Refund INV-42", options: { hooks } })) {
  // garditClaudeHook enforces onFailure: "block" and emits zero raw BigInt values
}
```

---

## 100-Concurrency Spend Cap Benchmark

Running `100` parallel `$1.50` calls against a `$100.00` cap (`pnpm bench`):

```text
Naive if (spent + amount <= cap) : committed=100/100 | blocked=0 | spent=$150.00 | OVERSPENT=$50.00
gardit atomic reserve->settle    : committed=66/100 | blocked=34 | spent=$99.00 | OVERSPENT=$0.00 | count=66
```

---

## CLI

```bash
npx gardit sim
npx gardit verify-receipts ./receipts.jsonl --pubkey ./public.pem
```

---

## Documentation & Examples

- [60-Second Stripe Refund Agent Starter (`examples/stripe-refund-agent-ts`)](./examples/stripe-refund-agent-ts/README.md)
- [LangGraph 1.2.x + FastMCP Python Starter (`examples/langgraph-approval-py`)](./examples/langgraph-approval-py/README.md)
- [Documentation Hub](./docs/README.md)
- [Architecture & Guarantees](./docs/architecture.md)
- [Security & Fact-Binding (11 Checks)](./docs/security-and-fact-binding.md)
- [Stores & Concurrency (Redis & Postgres)](./docs/stores.md)
- [Adapters & Integrations](./docs/adapters.md)
- [Self-Hosted Control Plane & Python SDK](./docs/control-plane.md)
- [Changelog](./CHANGELOG.md)
- [Security Policy](./SECURITY.md)

---

## License

Apache-2.0
