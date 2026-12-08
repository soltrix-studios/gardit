# Adapters & Integrations

All TypeScript adapters ship inside the single zero-runtime-dependency `gardit` package via tree-shakeable subpath exports. All framework and protocol SDKs remain optional peer dependencies.

## Available Subpaths

| Import Path | Primary Exports | Target Ecosystem |
| --- | --- | --- |
| `gardit` | `createGardit`, `MemoryStore`, `usd`, `usdCents`, `amount`, `assetUnits`, errors, receipts | Core engine & Stripe/fiat tools |
| `gardit/client` | `createGarditClient` | Remote HTTP client for `@gardit/server` |
| `gardit/redis` | `RedisStore` | `ioredis` / Redis / Valkey |
| `gardit/postgres` | `PostgresStore` | `pg` / PostgreSQL |
| `gardit/x402` | `attachX402Guard` | `@x402/fetch` / `@x402/core` |
| `gardit/mppx` | `mppxAuthorize` | `mppx/client` (`Spend.Authorize`) |
| `gardit/claude` | `garditClaudeHook` | `@anthropic-ai/claude-agent-sdk` (`PreToolUse`) |
| `gardit/openai` | `garditOpenAiGuardrail` | `@openai/agents` tool guardrails |
| `gardit/mcp` | `guardMcpTool`, `wrapStripeTools` | `@modelcontextprotocol/server` & Stripe agent toolkits |

---

## 1. HTTP 402 Payment Rails

### `gardit/mppx` (`mppx/client`)

Always pass `polyfill: false` to `Mppx.create()` unless you intentionally want global `fetch` patching. `mppxAuthorize` handles `mppx`'s synchronous `void` `commit()` / `release()` hooks safely on top of mandatory lease TTLs.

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
```

### `gardit/x402` (`@x402/fetch`)

Attaches payment requirement inspection, asset-decimals conversion, `payTo` allowlisting, and atomic reservation hooks directly to `x402Client`:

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

---

## 2. Agent SDKs & MCP Tool Wrappers

### `gardit/claude` (`@anthropic-ai/claude-agent-sdk`)

Provides a fail-closed `PreToolUse` hook matching your sensitive tools and serializing errors without raw `BigInt` values:

```ts
import { query } from "@anthropic-ai/claude-agent-sdk";
import { usdCents } from "gardit";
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
```

### `gardit/openai` (`@openai/agents`)

Creates a typed tool-level guardrail (`garditOpenAiGuardrail`) for `@openai/agents` (`>=0.17.1`). Always attach at the **tool** level (never agent-level input guardrails, which are skipped on downstream agent handoffs):

```ts
import { usdCents } from "gardit";
import { garditOpenAiGuardrail } from "gardit/openai";

const spendGuardrail = garditOpenAiGuardrail(firewall, {
  extract: (toolName, args, input) => {
    if (toolName !== "refund_invoice") return null;
    return {
      action: toolName,
      rail: "openai-agent",
      amount: usdCents(Number(args.amountCents ?? 0)),
      recipient: String(args.customerId ?? ""),
      idempotencyKey: input.toolCallId,
      dimensions: { tool: toolName },
    };
  },
});
```

### `gardit/mcp` (`guardMcpTool` & `wrapStripeTools`)

- **`guardMcpTool`:** Wraps an `@modelcontextprotocol/server` tool handler with atomic reserve/settle/release guardrails.
- **`wrapStripeTools`:** Wraps arrays of Stripe Agent Toolkit / tool-like definitions (`StripeToolLike`), forwarding `idempotencyKey` down to Stripe tool invocations (`forwardIdempotencyKey: true` by default).

```ts
import { usdCents } from "gardit";
import { guardMcpTool, wrapStripeTools } from "gardit/mcp";

const safeHandler = guardMcpTool(
  firewall,
  "mcp:refund",
  {
    extract: (args: { invoiceId: string; customerId: string; amountCents: number }) => ({
      action: "mcp:refund",
      rail: "mcp",
      amount: usdCents(args.amountCents),
      recipient: args.customerId,
      idempotencyKey: `mcp:${args.invoiceId}`,
      dimensions: { user: args.customerId },
    }),
  },
  async (args) => stripe.refunds.create({ charge: args.invoiceId, amount: args.amountCents }),
);

const safeStripeTools = wrapStripeTools(stripeToolkit.getTools(), firewall, {
  extract: (toolName, args) => ({
    action: toolName,
    rail: "stripe",
    amount: usdCents(Number(args.amount ?? 0)),
    recipient: typeof args.customer === "string" ? args.customer : undefined,
    idempotencyKey: typeof args.invoice === "string" ? `stripe:${args.invoice}` : undefined,
    dimensions: { tool: toolName },
  }),
});
```

---

## 3. Remote Control Plane Client (`gardit/client`)

When migrating from in-process enforcement to the self-hosted Control Plane (`@gardit/server`), swap `createGardit(...)` for `createGarditClient(...)` while keeping your `firewall.guard(...)` and adapter wiring unchanged:

```ts
import { createGarditClient } from "gardit/client";

const firewall = createGarditClient({
  endpoint: process.env.GARDIT_URL!, // e.g. http://127.0.0.1:8080
  apiKey: process.env.GARDIT_API_KEY!, // grdt_agent_...
  timeoutMs: 10_000,
});
```

---

## 4. Descriptive Error Handling

Every rejection throws a structured `GarditError` subclass (`BudgetExceededError`, `VelocityExceededError`, `FactBindingError`, `KillSwitchActiveError`, `GarditConflictError`, `GarditReplayError`, `AmbiguousStateError`, `ApprovalRequiredError`, `ApprovalRejectedError`, `ApprovalExpiredError`, `AuthError`, `StoreUnavailableError`):

- `err.code` (`GarditErrorCode`)
- `err.message`
- `err.hint` (human and agent actionable guidance)
- `err.format()` (clean formatted summary)
- `err.toJSON()` (JSON-safe object with base-10 money strings, never raw `BigInt`)

```ts
import {
  ApprovalRequiredError,
  BudgetExceededError,
  GarditError,
  KillSwitchActiveError,
} from "gardit";

try {
  await refundInvoice({ invoiceId: "inv_1", customerId: "cus_1", amountCents: 5000 });
} catch (err) {
  if (err instanceof ApprovalRequiredError) {
    console.log(`Pending approval: ${err.approvalId}`);
  } else if (err instanceof KillSwitchActiveError || err instanceof BudgetExceededError) {
    console.error(err.format());
  } else if (err instanceof GarditError) {
    console.error(JSON.stringify(err.toJSON()));
  }
  throw err;
}
```
