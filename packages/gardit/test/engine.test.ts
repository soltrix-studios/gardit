import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AmbiguousStateError,
  ApprovalRequiredError,
  BudgetExceededError,
  createGardit,
  GarditConflictError,
  GarditReplayError,
  MemoryStore,
  StoreUnavailableError,
  usd,
  VelocityExceededError,
  verifyReceiptChain,
  type StoreAdapter,
} from "../src/index.js";

describe("createGardit engine & 4-state idempotency", () => {
  it("enforces budgets and does NOT burn velocity tokens on rejected calls", async () => {
    const store = new MemoryStore();
    const fw = createGardit({
      store,
      limits: {
        buckets: [{ dimension: "user", window: "day", maxAmount: usd("10.00"), maxCount: 2 }],
      },
    });

    const pay = fw.guard(
      "pay",
      {
        extract: (dollars: string) => ({
          action: "pay",
          rail: "stripe",
          amount: usd(dollars),
          dimensions: { user: "u1" },
        }),
      },
      async (d) => d,
    );

    // Rejected for budget ($12 > $10) -> should NOT burn count=1
    await expect(pay("12.00")).rejects.toThrow(BudgetExceededError);

    // Two valid $4 calls should still succeed under maxCount: 2
    await expect(pay("4.00")).resolves.toBe("4.00");
    await expect(pay("4.00")).resolves.toBe("4.00");

    // Third call hits maxCount: 2
    await expect(pay("1.00")).rejects.toThrow(VelocityExceededError);
  });

  it("distinguishes IN_FLIGHT, COMMITTED, RELEASED, and AMBIGUOUS idempotency states", async () => {
    let nowMs = 1_000_000;
    const store = new MemoryStore();
    const fw = createGardit({
      store,
      now: () => nowMs,
      limits: {
        buckets: [{ dimension: "user", window: "day", maxAmount: usd("100.00") }],
      },
      factBinding: { requireIdempotencyKey: true, reservationLeaseTtlMs: 5_000 },
      classifyError: (err) =>
        err instanceof Error && err.message === "PRE_EFFECT_VALIDATION"
          ? "deterministic_pre_effect"
          : "ambiguous",
    });

    // 1. IN_FLIGHT duplicate + conflict
    const h1 = await fw.authorize({
      action: "refund",
      rail: "stripe",
      amount: usd("20.00"),
      idempotencyKey: "k1",
      dimensions: { user: "u1" },
    });

    await expect(
      fw.authorize({
        action: "refund",
        rail: "stripe",
        amount: usd("20.00"),
        idempotencyKey: "k1",
        dimensions: { user: "u1" },
      }),
    ).rejects.toThrow(GarditConflictError);

    await expect(
      fw.authorize({
        action: "refund",
        rail: "stripe",
        amount: usd("25.00"), // different payload on same key
        idempotencyKey: "k1",
        dimensions: { user: "u1" },
      }),
    ).rejects.toThrow(GarditConflictError);

    // 2. COMMITTED blocks replay with originalReceiptId
    const rcpt = await h1.settle();
    try {
      await fw.authorize({
        action: "refund",
        rail: "stripe",
        amount: usd("20.00"),
        idempotencyKey: "k1",
        dimensions: { user: "u1" },
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(GarditReplayError);
      expect((err as GarditReplayError).originalReceiptId).toBe(rcpt.receiptId);
    }

    // 3. Deterministic pre-effect error -> RELEASED (retry allowed)
    let attempt = 0;
    const flaky = fw.guard(
      "refund",
      {
        extract: () => ({
          action: "refund",
          rail: "stripe",
          amount: usd("10.00"),
          idempotencyKey: "k_det",
          dimensions: { user: "u1" },
        }),
      },
      async () => {
        attempt++;
        if (attempt === 1) throw new Error("PRE_EFFECT_VALIDATION");
        return "ok";
      },
    );
    await expect(flaky(undefined)).rejects.toThrow("PRE_EFFECT_VALIDATION");
    await expect(flaky(undefined)).resolves.toBe("ok");

    // 4. Ambiguous timeout -> AMBIGUOUS holds reservation & blocks blind retry until reconciled
    const timeoutAction = fw.guard(
      "refund",
      {
        extract: () => ({
          action: "refund",
          rail: "stripe",
          amount: usd("15.00"),
          idempotencyKey: "k_amb",
          dimensions: { user: "u1" },
        }),
      },
      async () => {
        throw new Error("ETIMEDOUT");
      },
    );
    await expect(timeoutAction(undefined)).rejects.toThrow("ETIMEDOUT");
    await expect(timeoutAction(undefined)).rejects.toThrow(AmbiguousStateError);

    // Budget should still hold the $15 ambiguous reservation before lease expiry
    const usageBefore = await store.getUsage("user=u1", "day", nowMs);
    expect(usageBefore.reservedMicro).toBe(15_000_000n);
    expect(usageBefore.spentMicro).toBe(30_000_000n);

    // Manual reconciliation releases it cleanly
    await fw.reconcile({ idempotencyKey: "k_amb", resolution: "RELEASED" });
    const usageAfter = await store.getUsage("user=u1", "day", nowMs);
    expect(usageAfter.reservedMicro).toBe(0n);
  });

  it("handles lease TTL auto-expiry and marks late settle() with lateSettlement: true without dropping spend", async () => {
    let nowMs = 1_000_000;
    const store = new MemoryStore();
    const fw = createGardit({
      store,
      now: () => nowMs,
      limits: {
        buckets: [{ dimension: "user", window: "day", maxAmount: usd("50.00") }],
      },
      factBinding: { reservationLeaseTtlMs: 1_000 },
    });

    const slowHandle = await fw.authorize({
      action: "payout",
      rail: "stripe",
      amount: usd("20.00"),
      idempotencyKey: "slow_1",
      dimensions: { user: "u1" },
    });

    // Advance past leaseTtlMs -> lease reaped
    nowMs += 2_000;
    const midUsage = await store.getUsage("user=u1", "day", nowMs);
    expect(midUsage.reservedMicro).toBe(0n);

    // Slow worker still finishes and settles -> spent MUST still be recorded + lateSettlement: true
    const rcpt = await slowHandle.settle();
    expect(rcpt.lateSettlement).toBe(true);
    const endUsage = await store.getUsage("user=u1", "day", nowMs);
    expect(endUsage.spentMicro).toBe(20_000_000n);
    expect(endUsage.count).toBe(1);
  });

  it("enforces approval threshold, fails closed on store outage, and verifies Ed25519 receipt chain", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    const fw = createGardit({
      limits: { buckets: [{ dimension: "global", window: "day", maxAmount: usd("500.00") }] },
      approval: { above: usd("100.00") },
      receipts: { signingKeyPem: privPem },
    });

    const h = await fw.authorize({
      action: "refund",
      rail: "stripe",
      amount: usd("25.00"),
      dimensions: {},
      facts: { apiKey: "sk_live_secretvalue1234567890", note: "Bearer supersecrettoken12345" },
    });
    const r = await h.settle();
    expect(r.redactedFacts?.apiKey).toBe("[REDACTED]");
    expect(r.redactedFacts?.note).toBe("[REDACTED]");

    await expect(
      fw.authorize({
        action: "refund",
        rail: "stripe",
        amount: usd("150.00"),
        dimensions: {},
      }),
    ).rejects.toThrow(ApprovalRequiredError);

    const chain = verifyReceiptChain(fw.getReceipts(), pubPem);
    expect(chain.ok).toBe(true);
    expect(chain.count).toBe(2);
    expect(chain.verifiedSignatures).toBe(2);

    // Fail-closed on store outage
    const brokenStore: StoreAdapter = {
      async reserve() {
        throw new Error("ECONNREFUSED");
      },
      async settle() {
        return { lateSettlement: false };
      },
      async release() {},
      async markAmbiguous() {},
      async setKillSwitch(scope) {
        return { scope, active: false, updatedAtMs: 0 };
      },
      async listKillSwitches() {
        throw new Error("ECONNREFUSED");
      },
      async createApproval() {
        throw new Error("ECONNREFUSED");
      },
      async getApproval() {
        return undefined;
      },
      async decideApproval() {
        throw new Error("ECONNREFUSED");
      },
      async listApprovals() {
        return [];
      },
    };
    const brokenFw = createGardit({
      store: brokenStore,
      limits: { buckets: [{ dimension: "global", window: "day", maxAmount: usd("100.00") }] },
    });
    await expect(
      brokenFw.authorize({ action: "x", rail: "stripe", amount: usd("1.00"), dimensions: {} }),
    ).rejects.toThrow(StoreUnavailableError);
  });
});
