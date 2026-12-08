# Architecture & Guarantees

`gardit` is a deterministic Transaction & Spend Firewall designed to sit directly on the execution path before an AI agent moves funds, triggers a refund, or commits an irreversible paid API call.

## 1. Dual-Mode Deployment

`gardit` runs in two modes backed by the same core engine:

1. **Embedded In-Process Mode (`npm install gardit`):**
   - Runs directly inside your Node.js/TypeScript backend (`MemoryStore`, `RedisStore`, or `PostgresStore`).
   - Zero network hops, zero sidecar proxy, and zero runtime npm dependencies.
2. **Self-Hosted Control Plane Mode (`ghcr.io/soltrix-studios/gardit` or `@gardit/server`):**
   - Wraps the same firewall engine behind an HTTP API (`POST /v1/authorize`, `/v1/settle`, `/v1/release`, `/v1/ambiguous`) and an embedded zero-CDN Web Dashboard.
   - Connects TypeScript (`createGarditClient` via `gardit/client`) and Python (`GarditClient` / `AsyncGarditClient` via `pip install gardit`) agents across your private VPC.

## 2. Exact Micro-Unit Money Math (`10^-6`)

Financial bugs frequently stem from mixing fiat cents (`10^-2`), USDC base units (`10^-6`), and IEEE-754 floating-point numbers. `gardit` standardizes all internal accounting on exact integer **micro-units** (`10^-6`, stored as `bigint` in TypeScript, `int` in Python, and `BIGINT` in PostgreSQL):

- `1 USD = 1_000_000n` (`MICRO_SCALE = 1_000_000n`, `MICRO_DECIMALS = 6`).
- Stripe cents multiply cleanly by `10_000n` via `usdCents(5000)` -> `$50.00`.
- Decimal strings parse deterministically via `usd("12.34")` or `amount("0.0001", { currency: "USDC", decimals: 6 })`.
- Token atomic amounts map via `amount(atomic, { currency, decimals })` or `assetUnits(atomic, decimals, currency)`.
- **Safe ceiling rounding:** Inputs with precision finer than 6 decimal places always round **UP (ceiling)** when scaling down to micro-units so fractional micro-charges can never truncate to `0`.
- **Redis 53-bit integer guard:** `assertSafeMicroAmount` enforces `MAX_SAFE_REDIS_MICRO = 9_007_199_254_740_991n` (approx. `$9.0B`) so Redis Lua IEEE-754 integer math remains exact and overflows fail closed.
- **Safe JSON serialization:** Money values serialize as base-10 strings (`{ currency, microAmount: "50000000", formatted: "50.000000 USD" }`), preventing `JSON.stringify` `BigInt` crashes in agent SDKs.

## 3. Atomic Reserve -> Execute -> Settle / Release

Checking `if (spent + amount <= cap)` and updating spend after an API call completes fails under parallel tool calls. `gardit` performs a two-phase atomic reservation:

```text
  Agent Call
      |
      v
  [1. Kill Switch + Approval + 11 Fact-Binding Checks]
      |
      v
  [2. Atomic Store Reserve (Memory / Redis Lua / Postgres)] --(Rejected)--> Error + Receipt
      | (Reservation Lease with TTL)
      v
  [3. Execute Side Effect (Stripe / MCP / x402 / mppx)]
      |
      +--> Success ---------------> Settle exact actual cost + Refund unused delta
      +--> Pre-effect Failure ----> Release reservation + Unlock idempotency key
      +--> Timeout / Uncertain ---> Mark AMBIGUOUS (Hold reservation + Hold idempotency lock)
```

- **Mandatory Lease TTL:** Every reservation expires automatically (`leaseTtlMs`, default `300_000` / 5 minutes; `idempotencyTtlMs`, default `86_400_000` / 24 hours; `approvalTtlMs`, default `1_800_000` / 30 minutes) so dropped connections, dropped `void` hooks, or container `SIGKILL`s cannot permanently leak budget capacity.
- **Actual Amount Settlement:** `handle.settle(actualAmount, externalRef)` supports settling less than reserved (refunding unused capacity) or reconciling higher late settlements (`lateSettlement: true` in `PostgresStore`).

## 4. 4-State Idempotency & Timeout Safety

`gardit` tracks every `idempotencyKey` across four explicit states:

| State | Meaning | Behavior on Retry |
| --- | --- | --- |
| `IN_FLIGHT` | Active reservation holds budget lease | Blocked with `GarditConflictError` (`IDEMPOTENCY_CONFLICT`) |
| `COMMITTED` | Side effect completed and settled | Blocked with `GarditReplayError` (`IDEMPOTENCY_REPLAY`) |
| `RELEASED` | Deterministic pre-effect failure | Safe to retry with the same `idempotencyKey` |
| `AMBIGUOUS` | Side effect outcome uncertain (timeout / `ECONNRESET` / 502 / 504) | Blocked with `AmbiguousStateError` (`AMBIGUOUS_STATE`) until TTL expiry or operator `/v1/reconcile` |

You can customize error classification via `classifyError` in `createGardit` or `createGarditClient`: return `"deterministic_pre_effect"` to release locks, or `"ambiguous"` to freeze both budget and key until reconciled.

## 5. Tamper-Evident Receipts

Every decision (allow, reserve, block, settle, release, ambiguous, or admin mutation) produces a structured receipt containing:

- `receiptId`, `timestampIso`, `decision`, `action`, `rail`, `intentHash`, redacted `facts` (secrets/tokens stripped via `redactValue`), `lateSettlement`, and optional `actorId`.
- SHA-256 hash chaining (`prevHash` starting from `GENESIS_PREV_HASH`, yielding `hash`).
- Optional local Ed25519 signing (`signReceipt` / `verifyReceiptChain` / `npx gardit verify-receipts <file.jsonl> --pubkey <pem>`).

## 6. Trust Boundary

Consistent with *SoK: Trust Boundaries Between Agent Commerce Protocols and Crypto Wallets* (`arXiv:2612.03456v1`):

> For crypto or wallet rails where signing keys reside in-process, `gardit` blocks prompt-injection policy drift, runaway spend loops, duplicate retries, and `payTo`/split substitutions. It is **not** a substitute for MPC or hardware enclave key custody (such as Privy, Fireblocks, Turnkey, or AWS Bedrock AgentCore). Always keep signing keys in an isolated signer behind `gardit`.
