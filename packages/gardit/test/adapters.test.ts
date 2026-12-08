import { describe, expect, it } from "vitest";
import { amount, createGardit, usd, usdCents } from "../src/index.js";
import { attachX402Guard, type X402ClientHookable } from "../src/adapters/x402.js";
import { mppxAuthorize } from "../src/adapters/mppx.js";
import { garditClaudeHook } from "../src/adapters/claude.js";
import { garditOpenAiGuardrail } from "../src/adapters/openai.js";
import { guardMcpTool, wrapStripeTools } from "../src/adapters/mcp.js";

describe("gardit adapters", () => {
  it("gardit/x402 blocks unauthorized payTo and enforces cumulative budget", async () => {
    const fw = createGardit({
      limits: {
        buckets: [
          {
            dimension: "agent",
            window: "day",
            maxAmount: amount(2_000_000n, { currency: "USDC", decimals: 6 }),
          },
        ],
      },
      factBinding: { allowedCurrencies: ["USDC"] },
    });

    const hooks: Record<string, (ctx: never) => Promise<unknown>> = {};
    const mockClient: X402ClientHookable = {
      onBeforePaymentCreation(fn) {
        hooks.before = fn as (ctx: never) => Promise<unknown>;
      },
      onAfterPaymentCreation(fn) {
        hooks.after = fn as (ctx: never) => Promise<unknown>;
      },
      onPaymentCreationFailure(fn) {
        hooks.fail = fn as (ctx: never) => Promise<unknown>;
      },
    };

    attachX402Guard(mockClient, fw, {
      allowedPayTo: ["0xMerchant00000000000000000000000000000001"],
      dimensions: () => ({ agent: "a1" }),
    });

    // Bad payTo blocked
    await expect(
      hooks.before!({
        selectedRequirements: {
          network: "eip155:8453",
          asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
          amount: "1500000", // $1.50
          payTo: "0xAttacker00000000000000000000000000000009",
        },
      } as never),
    ).rejects.toThrow(/allowedPayTo/);

    // Valid $1.50 succeeds and settles
    const ctx1 = {
      selectedRequirements: {
        network: "eip155:8453",
        asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        amount: "1500000",
        payTo: "0xMerchant00000000000000000000000000000001",
      },
    };
    await hooks.before!(ctx1 as never);
    await hooks.after!(ctx1 as never);

    // Second $1.50 exceeds $2.00 cap
    await expect(hooks.before!(ctx1 as never)).rejects.toThrow(/Budget exceeded/);
  });

  it("gardit/mppx wraps synchronous void commit()/release() safely without unhandled rejections", async () => {
    const fw = createGardit({
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("5.00") }] },
      factBinding: {
        allowedRecipients: ["0xpayee"],
      },
    });

    const settledErrors: unknown[] = [];
    const authorize = mppxAuthorize(fw, {
      dimensions: () => ({ agent: "m1" }),
      onSettlementError: (e) => settledErrors.push(e),
    });

    const auth = await authorize(
      {
        requirement: {
          protocol: "mpp",
          method: "tempo",
          intent: "charge",
          network: "eip155:42431",
          asset: "0xusdc",
          amount: 1_000_000n,
          recipient: "0xpayee",
          currency: "USD",
          decimals: 6,
        },
      },
      { challenge: { id: "chg_1" } },
    );

    expect(() => auth.commit()).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(settledErrors).toEqual([]);
    expect(fw.getReceipts().some((r) => r.decision === "COMMITTED")).toBe(true);
  });

  it("gardit/claude enforces onFailure: 'block', array shape, and zero BigInt in outputs", async () => {
    const fw = createGardit({
      limits: { perAction: usd("10.00") },
    });

    const hooks = garditClaudeHook(fw, {
      matcher: "^refund_",
      extract: (input) => ({
        action: input.tool_name,
        rail: "claude-agent",
        amount: usdCents(Number(input.tool_input.amount_cents ?? 0)),
        dimensions: { user: "u1" },
      }),
    });

    expect(Array.isArray(hooks.PreToolUse)).toBe(true);
    expect(hooks.PreToolUse[0]!.onFailure).toBe("block");
    expect(() => JSON.stringify(hooks)).not.toThrow();

    const denyRes = await hooks.PreToolUse[0]!.hooks[0]!({
      hook_event_name: "PreToolUse",
      session_id: "sess_1",
      tool_name: "refund_invoice",
      tool_input: { amount_cents: 5000 }, // $50 > $10
      tool_use_id: "tu_1",
    });

    expect(denyRes.continue).toBe(false);
    expect(denyRes.hookSpecificOutput?.permissionDecision).toBe("deny");
    expect(() => JSON.stringify(denyRes)).not.toThrow();
  });

  it("gardit/openai acts as tool-level guardrail and surfaces ApprovalRequiredError cleanly", async () => {
    const fw = createGardit({
      limits: { perAction: usd("500.00") },
      approval: { above: usd("100.00") },
    });

    const guardrail = garditOpenAiGuardrail(fw, {
      extract: (toolName, args) => ({
        action: toolName,
        rail: "openai-agents",
        amount: usdCents(Number(args.amountCents ?? 0)),
        dimensions: { agent: "billing" },
      }),
    });

    const res = await guardrail.execute({
      toolName: "issue_refund",
      toolArguments: JSON.stringify({ amountCents: 25000 }),
      toolCallId: "call_1",
    });

    expect(res.tripwireTriggered).toBe(true);
    expect(res.outputInfo.needsApproval).toBe(true);
    expect(res.outputInfo.code).toBe("APPROVAL_REQUIRED");
  });

  it("gardit/mcp wraps MCP tools and forwards idempotencyKey in wrapStripeTools", async () => {
    const fw = createGardit({
      limits: { buckets: [{ dimension: "global", window: "day", maxAmount: usd("100.00") }] },
    });

    const mcpHandler = guardMcpTool(
      fw,
      "mcp:refund",
      {
        extract: (args: { amountCents: number; id: string }) => ({
          action: "mcp:refund",
          rail: "mcp",
          amount: usdCents(args.amountCents),
          idempotencyKey: args.id,
          dimensions: {},
        }),
      },
      async (args) => ({ ok: true, id: args.id }),
    );
    await expect(mcpHandler({ amountCents: 1500, id: "m_1" }, {})).resolves.toEqual({
      ok: true,
      id: "m_1",
    });

    let seenOptions: Record<string, unknown> | undefined;
    const [wrappedStripe] = wrapStripeTools(
      [
        {
          name: "create_refund",
          async execute(_args, options) {
            seenOptions = options;
            return { refunded: true };
          },
        },
      ],
      fw,
      {
        extract: (_name, args) => ({
          action: "stripe:create_refund",
          rail: "stripe",
          amount: usdCents(Number(args.amountCents)),
          idempotencyKey: `stripe:${String(args.chargeId)}`,
          dimensions: {},
        }),
      },
    );

    await wrappedStripe!.execute!({ chargeId: "ch_9", amountCents: 1000 });
    expect(seenOptions?.idempotencyKey).toBe("stripe:ch_9");
  });
});
