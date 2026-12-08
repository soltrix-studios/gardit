# Security & Fact-Binding

`gardit` treats prompt-injected tool inputs, spoofed recipients, stale payment quotes, and concurrent retries as untrusted until deterministic validation and atomic storage checks pass.

## 1. The 11 Deterministic Fact-Binding Checks

All checks run synchronously before any store lock or external side effect is taken. Violations throw `FactBindingError` (`FACT_BINDING_FAILED`) with the offending `checkId` and a remediation `hint`.

| # | Check ID / Mechanism | What It Validates |
| --- | --- | --- |
| 1 | `CHECK_01_POSITIVE_BOUNDS` | Amount must be a valid `MicroMoney` instance (`> 0n` unless explicitly allowed) and within `MAX_SAFE_REDIS_MICRO` |
| 2 | `CHECK_02_CURRENCY_ALLOWLIST` | Currency/asset matches normalized allowlisted currencies configured in policy |
| 3 | `CHECK_03_PER_ACTION_CEILING` | Single-action amount does not exceed `limits.perAction` for its currency |
| 4 | `CHECK_04_RECIPIENT_ALLOWLIST` | Normalized recipient is present when `requireRecipient` is enabled and belongs to `allowedRecipients` / `allowedPayTo` |
| 5 | `CHECK_05_SPLITS_INTEGRITY` | Every split recipient is positive, passes recipient allowlist rules, and splits sum cleanly without exceeding the total |
| 6 | `CHECK_06_QUOTE_FRESHNESS` | Rejects stale `quotedAtMs` timestamps older than `maxQuoteAgeMs` |
| 7 | `CHECK_07_CHALLENGE_EXPIRY` | Rejects already-expired payment challenges / quotes (`expiresAtMs <= nowMs`) |
| 8 | `CHECK_08_IDEMPOTENCY_REQUIRED` | Enforces a non-empty `idempotencyKey` when `requireIdempotencyKey` is enabled |
| 9 | `CHECK_09_ORIGIN_PINNING` | Normalizes and pins `intent.origin` against `allowedOrigins` to stop cross-origin substitution |
| 10 | `CHECK_10_RAIL_POLICY` | Pins allowed execution rails (`allowedRails`) and blocks rail downgrade attempts |
| 11 | Canonical SHA-256 `intentHash` | Computes canonical SHA-256 `intentHash` across normalized amount, action, rail, recipient, splits, origin, and facts (excluding `approvalId` so human approval tokens remain bound strictly to the exact approved intent parameters) |

## 2. Atomic Emergency Kill Switches

Kill switches operate at five enforced scope keys: `"global"`, `"agent:<id>"`, `"rail:<rail>"`, `"user:<id>"`, and `"merchant:<id>"`.

- Switches are persisted directly inside the configured `StoreAdapter` (`MemoryStore`, `RedisStore` keys under `{gardit}:kill:*`, or `PostgresStore` `gardit_kill_switches` table).
- Enforcement happens **inside the atomic reserve step** (`RESERVE_LUA` in Redis, serializable transaction in Postgres), never via best-effort Pub/Sub events.
- If a kill switch activates *after* a human approves a high-value request but *before* the agent resumes execution, the resume fails closed with `KillSwitchActiveError` (`KILL_SWITCH_ACTIVE`).

## 3. Single-Use Human Approval Queue

High-value actions exceeding `approval.above` transition to a pending approval challenge (`ApprovalRequiredError`, HTTP `202` from `@gardit/server`):

- **Zero capacity lock while `PENDING`:** Unapproved requests never tie up spend budgets while waiting on an operator.
- **Pre-approval idempotency guard:** Already-`COMMITTED` or `AMBIGUOUS` idempotency keys reject immediately before creating duplicate approval challenges.
- **Exact intent binding & single-use consumption:** `approvalId` is excluded from `intentHash` computation and validated inside the atomic reserve lock against the stored `intentHash`, then atomically marked consumed so an approval token cannot be replayed or applied to altered parameters.

```ts
import { ApprovalRequiredError, usd } from "gardit";

const intent = {
  action: "stripe:payout",
  rail: "stripe",
  amount: usd("400.00"),
  recipient: "acct_vendor_1",
  idempotencyKey: "payout:po_99",
  dimensions: { agent: "finance-bot" },
};

try {
  const handle = await firewall.authorize(intent);
  await stripe.payouts.create({ amount: 400_00, currency: "usd" });
  await handle.settle();
} catch (err) {
  if (err instanceof ApprovalRequiredError) {
    // Pause workflow and resume only after operator approves err.approvalId
    const handle = await firewall.authorize({ ...intent, approvalId: err.approvalId });
    await stripe.payouts.create({ amount: 400_00, currency: "usd" });
    await handle.settle();
  }
}
```

## 4. Control Plane Authentication & Isolation (`@gardit/server`)

- **Server-side `agentId` enforcement:** `grdt_agent_*` API keys bind the key's assigned `agentId` server-side on `POST /v1/authorize`, preventing a compromised key from spoofing another bot's budget or bypassing per-agent kill switches.
- **Hashed keys & constant-time checks:** Keys are stored as HMAC-SHA256 digests and verified with `crypto.timingSafeEqual`. Raw keys are returned once on creation.
- **Cookie + CSRF Web UI sessions:** The embedded Control Plane dashboard authenticates exclusively via `HttpOnly; SameSite=Lax` cookies (`Secure` when enabled) paired with `X-Gardit-CSRF` header validation on mutating routes (never browser `localStorage`).
- **Admin mutation audit trail:** Kill-switch toggles, approval decisions, policy updates, key mints/revocations, and manual `AMBIGUOUS` reconciliations append signed/hash-chained entries with `actorId`.
