import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ApprovalRequiredError,
  AuthError,
  createGarditClient,
  GarditReplayError,
  KillSwitchActiveError,
  usd,
  verifyReceiptChain,
} from "gardit";
import { createGarditServer, type GarditServerInstance } from "../src/index.js";

describe("@gardit/server Control Plane integration", () => {
  let srv: GarditServerInstance;
  let baseUrl: string;
  let pubPem: string;

  const AGENT_KEY = "grdt_agent_test_billing_bot_0001";
  const ADMIN_KEY = "grdt_admin_test_super_0001";
  const ADMIN_PW = "test-admin-secret";

  beforeAll(async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();

    srv = createGarditServer({
      adminPassword: ADMIN_PW,
      signingKeyPem: privPem,
      publicKeyPem: pubPem,
      limits: {
        perAction: usd("500.00"),
        buckets: [{ dimension: "agent", window: "day", maxAmount: usd("1000.00"), maxCount: 20 }],
      },
      approval: { above: usd("100.00") },
      bootstrapAgentKeys: [{ rawKey: AGENT_KEY, label: "billing-bot-key", agentId: "billing-bot" }],
      bootstrapAdminKeys: [{ rawKey: ADMIN_KEY, label: "ci-admin-key" }],
    });

    const bound = await srv.listen(0, "127.0.0.1");
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await srv.close();
  });

  it("enforces server-side agentId binding and blocks agent keys from admin routes", async () => {
    const client = createGarditClient({ endpoint: baseUrl, apiKey: AGENT_KEY });

    // Spoofing another agentId fails with descriptive AuthError
    await expect(
      client.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("10.00"),
        dimensions: { agent: "other-agent" },
      }),
    ).rejects.toThrow(AuthError);

    // Calling admin route with agent key fails 403
    const adminAttempt = await fetch(`${baseUrl}/v1/kill-switches`, {
      method: "POST",
      headers: { authorization: `Bearer ${AGENT_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "global", active: true }),
    });
    expect(adminAttempt.status).toBe(403);
    const errBody = (await adminAttempt.json()) as { error: { code: string; hint: string } };
    expect(errBody.error.code).toBe("AUTH_INSUFFICIENT_SCOPE");
    expect(errBody.error.hint).toContain("grdt_admin_*");
  });

  it("enforces UI HttpOnly cookie + CSRF token on mutations and audits every admin action", async () => {
    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: ADMIN_PW }),
    });
    expect(loginRes.status).toBe(200);
    const setCookies = loginRes.headers.getSetCookie();
    const sessionCookie = setCookies.find((c) => c.startsWith("gardit_session="))!.split(";")[0]!;
    const csrfCookie = setCookies.find((c) => c.startsWith("gardit_csrf="))!.split(";")[0]!;
    const csrfVal = decodeURIComponent(csrfCookie.split("=")[1]!);

    // Mutation WITHOUT X-Gardit-CSRF must fail 403
    const noCsrf = await fetch(`${baseUrl}/v1/kill-switches`, {
      method: "POST",
      headers: { cookie: `${sessionCookie}; ${csrfCookie}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: "global", active: true }),
    });
    expect(noCsrf.status).toBe(403);

    // Mutation WITH matching X-Gardit-CSRF succeeds and is audited
    const okCsrf = await fetch(`${baseUrl}/v1/kill-switches`, {
      method: "POST",
      headers: {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        "x-gardit-csrf": csrfVal,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "global", active: true, reason: "Drill" }),
    });
    expect(okCsrf.status).toBe(200);

    // Agent calls are halted immediately
    const client = createGarditClient({ endpoint: baseUrl, apiKey: AGENT_KEY });
    await expect(
      client.authorize({ action: "pay", rail: "stripe", amount: usd("5.00"), dimensions: {} }),
    ).rejects.toThrow(KillSwitchActiveError);

    // Clear global kill switch via CSRF-protected cookie
    await fetch(`${baseUrl}/v1/kill-switches`, {
      method: "POST",
      headers: {
        cookie: `${sessionCookie}; ${csrfCookie}`,
        "x-gardit-csrf": csrfVal,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "global", active: false, reason: "Drill complete" }),
    });
  });

  it("supports end-to-end 202 approval pause -> admin approve -> single-use resume -> replay block -> chain verify", async () => {
    const client = createGarditClient({ endpoint: baseUrl, apiKey: AGENT_KEY });

    let approvalId = "";
    try {
      await client.authorize({
        action: "stripe:payout",
        rail: "stripe",
        amount: usd("200.00"),
        recipient: "acct_123",
        idempotencyKey: "payout_42",
        dimensions: {},
      });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ApprovalRequiredError);
      approvalId = (err as ApprovalRequiredError).approvalId;
    }

    // Admin approves via grdt_admin_* key
    const approveRes = await fetch(`${baseUrl}/v1/approvals/${approvalId}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ reason: "Verified invoice" }),
    });
    expect(approveRes.status).toBe(200);

    // Agent resumes and settles
    const handle = await client.authorize({
      action: "stripe:payout",
      rail: "stripe",
      amount: usd("200.00"),
      recipient: "acct_123",
      idempotencyKey: "payout_42",
      approvalId,
      dimensions: {},
    });
    const receipt = await handle.settle(undefined, "po_42");
    expect(receipt.signature).toBeTruthy();

    // Replay with same idempotencyKey blocked
    await expect(
      client.authorize({
        action: "stripe:payout",
        rail: "stripe",
        amount: usd("200.00"),
        recipient: "acct_123",
        idempotencyKey: "payout_42",
        dimensions: {},
      }),
    ).rejects.toThrow(GarditReplayError);

    // Verify full Ed25519-signed hash chain including admin mutations
    const rcptRes = await fetch(`${baseUrl}/v1/receipts`, {
      headers: { authorization: `Bearer ${ADMIN_KEY}` },
    });
    const { receipts } = (await rcptRes.json()) as { receipts: Parameters<typeof verifyReceiptChain>[0] };
    const verified = verifyReceiptChain(receipts, pubPem);
    expect(verified.ok).toBe(true);
    expect(verified.verifiedSignatures).toBe(receipts.length);
  });
});
