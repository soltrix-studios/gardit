import { createServer, type IncomingMessage } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ApprovalRequiredError, createGarditClient, usd } from "gardit";
import {
  createGarditServer,
  signWebhookPayload,
  validateWebhookUrl,
  verifyWebhookSignature,
  WebhookDispatcher,
  type GarditServerInstance,
} from "../src/index.js";

async function readRaw(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Webhook SSRF protection, HMAC signatures, and non-blocking dispatch", () => {
  it("blocks insecure HTTP by default, blocks cloud metadata IPs, and validates HMAC signatures", () => {
    expect(() => validateWebhookUrl("http://example.com/hook")).toThrow(/HTTPS required/);
    expect(() => validateWebhookUrl("http://example.com/hook", { allowInsecure: true })).not.toThrow();

    expect(() => validateWebhookUrl("https://169.254.169.254/latest/meta-data")).toThrow(/blocked/);
    expect(() => validateWebhookUrl("https://169.254.170.2/v2/credentials")).toThrow(/blocked/);
    expect(() => validateWebhookUrl("https://metadata.google.internal/computeMetadata")).toThrow(/blocked/);
    expect(() => validateWebhookUrl("https://[fe80::1]/hook")).toThrow(/blocked/);
    expect(() => validateWebhookUrl("https://[fd00:ec2::254]/hook")).toThrow(/blocked/);

    const secret = "whsec_test_123456";
    const body = JSON.stringify({ event: "approval.created", data: { amount: "120.00" } });
    const nowSec = 1_765_000_000;
    const header = signWebhookPayload(secret, nowSec, body);

    expect(verifyWebhookSignature(secret, header, body, { nowSec })).toBe(true);
    expect(verifyWebhookSignature(secret, header, `${body}tampered`, { nowSec })).toBe(false);
    expect(verifyWebhookSignature("wrong_secret", header, body, { nowSec })).toBe(false);
    expect(verifyWebhookSignature(secret, header, body, { nowSec: nowSec + 600, toleranceSec: 300 })).toBe(false);
  });

  it("retries transient 503 failures and enforces redirect: error", async () => {
    const seen: Array<{ redirect?: RequestRedirect; status: number }> = [];
    let attempt = 0;
    const dispatcher = new WebhookDispatcher({
      targets: [{ url: "https://hooks.example.com/gardit", secret: "sec_1" }],
      retryDelaysMs: [10, 10],
      fetchFn: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        attempt += 1;
        const status = attempt === 1 ? 503 : 200;
        seen.push({ redirect: init?.redirect, status });
        return new Response("ok", { status });
      }) as typeof globalThis.fetch,
    });

    dispatcher.enqueue("kill_switch.triggered", { scope: "global", apiKey: "sk_live_secret_123" });
    await dispatcher.flush();
    dispatcher.close();

    expect(seen).toHaveLength(2);
    expect(seen[0]?.redirect).toBe("error");
    expect(seen[1]?.status).toBe(200);
  });

  describe("live HTTP end-to-end delivery from @gardit/server", () => {
    const WEBHOOK_SECRET = "whsec_live_e2e_secret";
    const AGENT_KEY = "grdt_agent_wh_test_0001";
    const ADMIN_KEY = "grdt_admin_wh_test_0001";
    const received: Array<{
      event: string;
      delivery: string;
      signature: string;
      rawBody: string;
      parsed: { id: string; event: string; data: Record<string, unknown> };
    }> = [];
    let receiverDelayMs = 200;
    let receiverServer: ReturnType<typeof createServer>;
    let garditServer: GarditServerInstance;
    let garditUrl: string;

    beforeAll(async () => {
      receiverServer = createServer(async (req, res) => {
        const rawBody = await readRaw(req);
        if (receiverDelayMs > 0) {
          await new Promise((r) => setTimeout(r, receiverDelayMs));
        }
        received.push({
          event: String(req.headers["x-gardit-event"] ?? ""),
          delivery: String(req.headers["x-gardit-delivery"] ?? ""),
          signature: String(req.headers["x-gardit-signature"] ?? ""),
          rawBody,
          parsed: JSON.parse(rawBody),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise<void>((resolve) => receiverServer.listen(0, "127.0.0.1", () => resolve()));
      const addr = receiverServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;

      garditServer = createGarditServer({
        adminPassword: "pw",
        limits: {
          perAction: usd("500.00"),
          buckets: [{ dimension: "agent", window: "day", maxAmount: usd("2000.00") }],
        },
        approval: { above: usd("50.00") },
        bootstrapAgentKeys: [{ rawKey: AGENT_KEY, label: "wh-bot", agentId: "wh-bot" }],
        bootstrapAdminKeys: [{ rawKey: ADMIN_KEY, label: "wh-admin" }],
        webhooks: [{ url: `http://127.0.0.1:${port}/webhook`, secret: WEBHOOK_SECRET }],
        webhookAllowInsecure: true,
        webhookRetryDelaysMs: [10, 10],
      });
      const bound = await garditServer.listen(0, "127.0.0.1");
      garditUrl = bound.url;
    });

    afterAll(async () => {
      await garditServer.close();
      await new Promise<void>((resolve) => receiverServer.close(() => resolve()));
    });

    it("delivers signed approval.created (non-blocking), approval.decided, receipt.ambiguous, and kill_switch.triggered", async () => {
      const client = createGarditClient({ endpoint: garditUrl, apiKey: AGENT_KEY });

      // 1. approval.created must NOT block on 200ms slow webhook receiver
      const t0 = Date.now();
      let approvalId = "";
      try {
        await client.authorize({
          action: "stripe:refund",
          rail: "stripe",
          amount: usd("120.00"),
          recipient: "cus_123",
          idempotencyKey: "wh_appr_1",
          dimensions: {},
          facts: { apiKey: "sk_test_should_redact" },
        });
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(ApprovalRequiredError);
        approvalId = (err as ApprovalRequiredError).approvalId;
      }
      const elapsedMs = Date.now() - t0;
      expect(elapsedMs).toBeLessThan(150);

      // Speed up receiver for remaining events
      await garditServer.webhooks.flush();
      receiverDelayMs = 0;

      // 2. approval.decided
      const approveRes = await fetch(`${garditUrl}/v1/approvals/${approvalId}/approve`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ reason: "Approved in webhook test" }),
      });
      expect(approveRes.status).toBe(200);

      // 3. receipt.ambiguous
      const h = await client.authorize({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd("15.00"),
        idempotencyKey: "wh_ambig_1",
        dimensions: {},
      });
      await h.markAmbiguous("Simulated gateway timeout");

      // 4. kill_switch.triggered
      const ksRes = await fetch(`${garditUrl}/v1/kill-switches`, {
        method: "POST",
        headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ scope: "agent:wh-bot", active: true, reason: "Webhook drill" }),
      });
      expect(ksRes.status).toBe(200);

      await garditServer.webhooks.flush();

      const eventNames = received.map((r) => r.event);
      expect(eventNames).toContain("approval.created");
      expect(eventNames).toContain("approval.decided");
      expect(eventNames).toContain("receipt.ambiguous");
      expect(eventNames).toContain("kill_switch.triggered");

      for (const item of received) {
        expect(item.delivery).toMatch(/^whd_/);
        expect(verifyWebhookSignature(WEBHOOK_SECRET, item.signature, item.rawBody)).toBe(true);
      }

      // Check webhook delivery counter on /metrics
      const metricsRes = await fetch(`${garditUrl}/metrics`, {
        headers: { authorization: `Bearer ${ADMIN_KEY}` },
      });
      expect(metricsRes.status).toBe(200);
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain('gardit_webhook_deliveries_total{status="success"} 4');
    });
  });
});
