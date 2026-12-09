# gardit

[![npm](https://img.shields.io/npm/v/gardit?logo=npm)](https://www.npmjs.com/package/gardit)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

**In-process, zero-cloud, no sidecar proxy: one atomic budget across Stripe/fiat tools, MCP servers, embedded agent SDKs, `mppx`, and `x402`.**

`gardit` is a zero-dependency TypeScript Transaction & Spend Firewall for AI agents. It sits directly inside your backend process and enforces deterministic pre-execution guardrails before any money moves or irreversible action fires:

- **Atomic Reserve -> Execute -> Settle / Release:** Concurrency-safe `MemoryStore`, `RedisStore` (single atomic Lua `EVAL`), and `PostgresStore` (sorted deadlock-free advisory locks) with mandatory lease TTLs so crashed workers never permanently leak capacity.
- **Exact Micro-Unit Integer Math (`10^-6`):** `1 USD = 1_000_000n` (`bigint`). Stripe cents (`10^-2`) and USDC atomic units (`10^-6`) never collide or round to zero, while staying exact inside Redis Lua's 53-bit integer limit (`MAX_SAFE_REDIS_MICRO`, approx. `$9.0B`).
- **4-State Idempotency & Ambiguous Timeout Safety:** `IN_FLIGHT`, `COMMITTED`, `RELEASED`, and `AMBIGUOUS`. Network timeouts hold both the reservation and idempotency lock so blind retries cannot double-refund or double-pay.
- **11 Deterministic Fact-Binding Checks:** Inspired by *SoK: Trust Boundaries Between Agent Commerce Protocols and Crypto Wallets* (`arXiv:2612.03456v1`), validating recipient allowlists, splits sum/integrity, currency/asset match, per-action ceilings, quote freshness, expiry, origin pinning, rail downgrade protection, and canonical SHA-256 intent hashes.
- **Tamper-Evident Local Receipts:** Secret-redacted, hash-chained JSON receipts with optional local Ed25519 signing and `npx gardit verify-receipts`.

---

## Trust Boundary (Read This First)

For crypto/wallet rails where private keys reside in-process, **`gardit` stops prompt-injection exploits, runaway spend loops, duplicate retries, and `payTo`/split substitutions. It is NOT a substitute for MPC or enclave key custody** (such as Privy, Fireblocks, Turnkey, or AWS Bedrock AgentCore). Deploy `gardit` in front of your policy intent *before* passing requests to an isolated signer.

---

## Install

```bash
npm install gardit
```

Zero runtime dependencies. Works on Node.js >=20 with optional peer integrations for `ioredis`, `pg`, `mppx`, `@x402/fetch`, `@anthropic-ai/claude-agent-sdk`, `@openai/agents`, and `@modelcontextprotocol/server`.

---

## Subpath Exports

| Import | Purpose |
| --- | --- |
| `gardit` | `createGardit`, `MemoryStore`, `usd`, `usdCents`, `amount`, `assetUnits`, errors, receipts |
| `gardit/client` | `createGarditClient` remote client for `@gardit/server` |
| `gardit/redis` | `RedisStore` (`ioredis` / Redis / Valkey) |
| `gardit/postgres` | `PostgresStore` (`pg` / PostgreSQL) |
| `gardit/x402` | `attachX402Guard` (`@x402/fetch`) |
| `gardit/mppx` | `mppxAuthorize` (`mppx/client`) |
| `gardit/claude` | `garditClaudeHook` (`@anthropic-ai/claude-agent-sdk`) |
| `gardit/openai` | `garditOpenAiGuardrail` (`@openai/agents`) |
| `gardit/mcp` | `guardMcpTool` & `wrapStripeTools` (`@modelcontextprotocol/server` & Stripe tools) |

---

## Quickstart

### 1. Stripe / Fiat Action Guard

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

### 2. `mppx/client` (`Spend.Authorize`, no global `fetch` clobbering)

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

### 3. `@x402/fetch`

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

### 4. `@anthropic-ai/claude-agent-sdk` (`PreToolUse`, fail-closed)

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

## CLI

```bash
npx gardit sim
npx gardit verify-receipts ./receipts.jsonl --pubkey ./public.pem
```

---

## Full Documentation

- [Documentation Hub](https://github.com/soltrix-studios/gardit/blob/main/docs/README.md)
- [Changelog](https://github.com/soltrix-studios/gardit/blob/main/CHANGELOG.md)
- [Control Plane (`@gardit/server`) & Python SDK](https://github.com/soltrix-studios/gardit/blob/main/docs/control-plane.md)

## License

Apache-2.0
