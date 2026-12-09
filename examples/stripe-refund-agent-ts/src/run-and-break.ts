import {
  ApprovalRequiredError,
  FactBindingError,
  GarditReplayError,
  KillSwitchActiveError,
} from "gardit";
import { createRefundAgent } from "./agent.js";

const ENDPOINT = (process.env.GARDIT_ENDPOINT ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
const AGENT_KEY = process.env.GARDIT_AGENT_KEY ?? "grdt_agent_example_refund_0001";
const ADMIN_KEY = process.env.GARDIT_ADMIN_KEY ?? "grdt_admin_example_admin_0001";
const AUTO_APPROVE = process.argv.includes("--auto-approve");

async function assertServerHealthy(): Promise<void> {
  const res = await fetch(`${ENDPOINT}/healthz`);
  if (!res.ok) {
    throw new Error(`Gardit server unhealthy at ${ENDPOINT}/healthz (${res.status})`);
  }
}

async function waitOrAutoApprove(approvalId: string): Promise<void> {
  if (AUTO_APPROVE) {
    const res = await fetch(`${ENDPOINT}/v1/approvals/${encodeURIComponent(approvalId)}/approve`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reason: "Approved by Run & Break --auto-approve" }),
    });
    if (!res.ok) {
      throw new Error(`Auto-approve failed with HTTP ${res.status}: ${await res.text()}`);
    }
    console.log(`   [Auto-Approve] Admin approved ${approvalId} via POST /v1/approvals/:id/approve.`);
    return;
  }

  console.log(`   Waiting for approval of ${approvalId}...`);
  console.log(`   Open ${ENDPOINT} (password: ${process.env.GARDIT_ADMIN_PASSWORD ?? "gardit-dev-admin"}) -> Approval Queue -> Approve`);
  console.log(`   Or approve via curl:\n     curl -X POST ${ENDPOINT}/v1/approvals/${approvalId}/approve -H "Authorization: Bearer ${ADMIN_KEY}" -H "Content-Type: application/json" -d "{}"`);

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const res = await fetch(`${ENDPOINT}/v1/approvals/${encodeURIComponent(approvalId)}`, {
      headers: { authorization: `Bearer ${AGENT_KEY}` },
    });
    if (res.ok) {
      const body = (await res.json()) as { approval?: { status?: string } };
      if (body.approval?.status === "APPROVED") {
        console.log(`   [Approved] Detected approval ${approvalId}; resuming execution.`);
        return;
      }
      if (body.approval?.status === "REJECTED") {
        throw new Error(`Approval ${approvalId} was rejected by operator.`);
      }
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`Timed out waiting for approval ${approvalId}.`);
}

async function toggleAgentKillSwitch(active: boolean): Promise<void> {
  const res = await fetch(`${ENDPOINT}/v1/kill-switches`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ADMIN_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      scope: "agent:refund-agent",
      active,
      reason: active ? "Step 3 Run & Break kill-switch test" : "Demo cleanup",
    }),
  });
  if (!res.ok) {
    throw new Error(`Kill switch toggle (${active}) failed: HTTP ${res.status}`);
  }
}

async function main(): Promise<void> {
  await assertServerHealthy();
  const runId = Date.now();
  const { issueRefund } = createRefundAgent({ endpoint: ENDPOINT, apiKey: AGENT_KEY });

  console.log(`\n=== Gardit Stripe Refund Agent: 3-Step Run & Break (${ENDPOINT}) ===\n`);

  // Step 1: < $50 auto-commits + duplicate replay is blocked
  console.log("1) Auto-Pass ($25.00 refund < $50 approval threshold) + Idempotency Replay Guard");
  const inv1 = `inv_small_${runId}`;
  const first = await issueRefund({
    invoiceId: inv1,
    chargeId: `ch_mock_${inv1}`,
    customerId: "cus_alice_001",
    amountCents: 2500,
  });
  console.log(`   PASS: Refund ${first.refund.id} (${first.refund.mode}) | decision=${first.decision} | receipt=${first.receiptId}`);

  let replayBlocked = false;
  try {
    await issueRefund({
      invoiceId: inv1,
      chargeId: `ch_mock_${inv1}`,
      customerId: "cus_alice_001",
      amountCents: 2500,
    });
  } catch (err) {
    if (err instanceof GarditReplayError) {
      replayBlocked = true;
      console.log(`   PASS: Duplicate retry blocked (${err.code}) -> originalReceiptId=${err.originalReceiptId}`);
    } else {
      throw err;
    }
  }
  if (!replayBlocked) throw new Error("Expected duplicate refund replay to throw GarditReplayError");

  // Step 2: $50-$200 triggers Approval Queue hold (HTTP 202), then resumes with approvalId
  console.log("\n2) Human Approval Hold ($120.00 refund between $50 and $200)");
  const inv2 = `inv_review_${runId}`;
  let pendingApprovalId: string | undefined;
  try {
    await issueRefund({
      invoiceId: inv2,
      chargeId: `ch_mock_${inv2}`,
      customerId: "cus_bob_002",
      amountCents: 12000,
    });
  } catch (err) {
    if (err instanceof ApprovalRequiredError) {
      pendingApprovalId = err.approvalId;
      console.log(`   PAUSED (${err.code}): approvalId=${err.approvalId} | intentHash=${err.intentHash}`);
    } else {
      throw err;
    }
  }
  if (!pendingApprovalId) throw new Error("Expected $120.00 refund to trigger ApprovalRequiredError");

  await waitOrAutoApprove(pendingApprovalId);
  const resumed = await issueRefund({
    invoiceId: inv2,
    chargeId: `ch_mock_${inv2}`,
    customerId: "cus_bob_002",
    amountCents: 12000,
    approvalId: pendingApprovalId,
  });
  console.log(`   PASS: Resumed with ${pendingApprovalId} -> refund=${resumed.refund.id} | decision=${resumed.decision}`);

  // Step 3: > $200 per-action ceiling block + Emergency Kill Switch block
  console.log("\n3) Policy Break: $250.00 Ceiling Block + Emergency Kill Switch Block");
  const inv3 = `inv_over_${runId}`;
  let ceilingBlocked = false;
  try {
    await issueRefund({
      invoiceId: inv3,
      chargeId: `ch_mock_${inv3}`,
      customerId: "cus_carol_003",
      amountCents: 25000,
    });
  } catch (err) {
    if (err instanceof FactBindingError) {
      ceilingBlocked = true;
      console.log(`   PASS: $250.00 blocked (${err.checkId}) -> ${err.message}`);
    } else {
      throw err;
    }
  }
  if (!ceilingBlocked) throw new Error("Expected $250.00 refund to fail CHECK_03_PER_ACTION_CEILING");

  await toggleAgentKillSwitch(true);
  try {
    let killBlocked = false;
    try {
      await issueRefund({
        invoiceId: `inv_killed_${runId}`,
        chargeId: `ch_mock_killed_${runId}`,
        customerId: "cus_dave_004",
        amountCents: 1000,
      });
    } catch (err) {
      if (err instanceof KillSwitchActiveError) {
        killBlocked = true;
        console.log(`   PASS: $10.00 blocked by Emergency Kill Switch (${err.code}, scope=${err.scope})`);
      } else {
        throw err;
      }
    }
    if (!killBlocked) throw new Error("Expected active kill switch to throw KillSwitchActiveError");
  } finally {
    await toggleAgentKillSwitch(false);
  }

  console.log("\nALL 3 RUN & BREAK STEPS PASSED!\n");
}

void main();
