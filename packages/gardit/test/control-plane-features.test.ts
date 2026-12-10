import { describe, expect, it } from "vitest";
import {
  ApprovalExpiredError,
  ApprovalRejectedError,
  ApprovalRequiredError,
  BudgetExceededError,
  createGardit,
  GarditError,
  InvalidMoneyError,
  KillSwitchActiveError,
  MemoryStore,
  usd,
  verifyReceiptChain,
} from "../src/index.js";

describe("descriptive errors, atomic kill switches, and single-use approvals", () => {
  it("exposes descriptive message, hint, format(), and JSON-safe toJSON() on all errors", () => {
    const mErr = new InvalidMoneyError("bad float");
    expect(mErr.hint).toContain("usd");
    expect(mErr.format()).toContain("[GARDIT:INVALID_MONEY]");
    expect(() => JSON.stringify(mErr.toJSON())).not.toThrow();

    const bErr = new BudgetExceededError("user=u1:day", 500_000n, "Budget exceeded");
    expect(bErr.hint).toContain("user=u1:day");
    expect(bErr.format()).toContain("Hint:");
    expect(() => JSON.stringify(bErr.toJSON())).not.toThrow();
  });

  it("enforces kill switches atomically and blocks pending/approved approval resumes", async () => {
    const store = new MemoryStore();
    const fw = createGardit({
      store,
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("500.00") }] },
      approval: { above: usd("100.00") },
    });

    // Trigger approval pause (must NOT reserve budget while PENDING)
    let approvalId = "";
    try {
      await fw.authorize({
        action: "stripe:payout",
        rail: "stripe",
        amount: usd("200.00"),
        dimensions: { agent: "bot-1" },
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      approvalId = (err as ApprovalRequiredError).approvalId;
    }

    const usageWhilePending = await store.getUsage("agent=bot-1", "day");
    expect(usageWhilePending.reservedMicro).toBe(0n);

    // Approve it
    await fw.decideApproval({ approvalId, decision: "APPROVED", decidedBy: "cfo@acme.com" });

    // Activate per-agent kill switch BEFORE agent resumes
    await fw.setKillSwitch("agent:bot-1", true, { reason: "Suspected loop", updatedBy: "secops" });

    // Resuming with approved approvalId MUST be blocked by kill switch AND must NOT consume approval
    await expect(
      fw.authorize({
        action: "stripe:payout",
        rail: "stripe",
        amount: usd("200.00"),
        approvalId,
        dimensions: { agent: "bot-1" },
      }),
    ).rejects.toThrow(KillSwitchActiveError);

    const apprAfterKill = await fw.getApproval(approvalId);
    expect(apprAfterKill?.status).toBe("APPROVED");

    // Clear kill switch -> resume succeeds ONCE, then replay of same approvalId is blocked
    await fw.setKillSwitch("agent:bot-1", false);
    const h = await fw.authorize({
      action: "stripe:payout",
      rail: "stripe",
      amount: usd("200.00"),
      approvalId,
      dimensions: { agent: "bot-1" },
    });
    await h.settle();

    await expect(
      fw.authorize({
        action: "stripe:payout",
        rail: "stripe",
        amount: usd("200.00"),
        approvalId,
        dimensions: { agent: "bot-1" },
      }),
    ).rejects.toThrow(/already been consumed/);
  });

  it("enforces cross-agent rejection, distinct APPROVAL_REJECTED vs APPROVAL_EXPIRED, and intentHash binding", async () => {
    let nowMs = 1_000_000;
    const store = new MemoryStore();
    const fw = createGardit({
      store,
      now: () => nowMs,
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("500.00") }] },
      approval: { above: usd("50.00"), ttlMs: 10_000 },
    });

    // Request 1 -> reject
    let apprReject = "";
    try {
      await fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("80.00"),
        dimensions: { agent: "bot-a" },
      });
    } catch (e) {
      apprReject = (e as ApprovalRequiredError).approvalId;
    }
    await fw.decideApproval({ approvalId: apprReject, decision: "REJECTED", reason: "Fraud alert" });
    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("80.00"),
        approvalId: apprReject,
        dimensions: { agent: "bot-a" },
      }),
    ).rejects.toThrow(ApprovalRejectedError);

    // Request 2 -> approve, then test cross-agent & intent tampering, then expire
    let apprOk = "";
    try {
      await fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("80.00"),
        dimensions: { agent: "bot-a" },
      });
    } catch (e) {
      apprOk = (e as ApprovalRequiredError).approvalId;
    }
    await fw.decideApproval({ approvalId: apprOk, decision: "APPROVED" });

    // Cross-agent blocked
    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("80.00"),
        approvalId: apprOk,
        dimensions: { agent: "bot-b" },
      }),
    ).rejects.toThrow(GarditError);

    // Tampered amount blocked
    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("90.00"),
        approvalId: apprOk,
        dimensions: { agent: "bot-a" },
      }),
    ).rejects.toThrow(/intentHash/);

    // Advance clock past TTL -> APPROVAL_EXPIRED
    nowMs += 20_000;
    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("80.00"),
        approvalId: apprOk,
        dimensions: { agent: "bot-a" },
      }),
    ).rejects.toThrow(ApprovalExpiredError);
  });

  it("records requestedMicro on APPROVAL_REQUIRED and DENIED_* receipts without breaking chain verification", async () => {
    const fw = createGardit({
      limits: { perAction: usd("200.00") },
      approval: { above: usd("50.00") },
    });

    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("120.00"),
        recipient: "cus_bob",
        dimensions: { agent: "refund-agent" },
      }),
    ).rejects.toThrow(ApprovalRequiredError);

    await expect(
      fw.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("250.00"),
        recipient: "cus_bob",
        dimensions: { agent: "refund-agent" },
      }),
    ).rejects.toThrow(/200\.000000 USD/);

    const receipts = fw.getReceipts();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]?.decision).toBe("APPROVAL_REQUIRED");
    expect(receipts[0]?.requestedMicro).toBe("120000000");
    expect(receipts[0]?.reservedMicro).toBe("0");
    expect(receipts[0]?.settledMicro).toBe("0");

    expect(receipts[1]?.decision).toBe("DENIED_FACT_BINDING");
    expect(receipts[1]?.requestedMicro).toBe("250000000");
    expect(receipts[1]?.reservedMicro).toBe("0");
    expect(receipts[1]?.settledMicro).toBe("0");

    expect(verifyReceiptChain(receipts).ok).toBe(true);
  });
});
