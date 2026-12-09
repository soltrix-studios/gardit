import { randomUUID } from "node:crypto";

export interface StripeRefundRequest {
  readonly chargeId: string;
  readonly amountCents: number;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

export interface StripeRefundResult {
  readonly id: string;
  readonly charge: string;
  readonly amountCents: number;
  readonly status: "succeeded" | "pending";
  readonly mode: "mock" | "stripe_test_api";
}

export class StripePreEffectError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "StripePreEffectError";
    this.statusCode = statusCode;
  }
}

export async function executeStripeRefund(req: StripeRefundRequest): Promise<StripeRefundResult> {
  const useMock = (process.env.MOCK_STRIPE ?? "true").toLowerCase() !== "false";

  if (useMock) {
    return {
      id: `re_mock_${randomUUID().slice(0, 12)}`,
      charge: req.chargeId,
      amountCents: req.amountCents,
      status: "succeeded",
      mode: "mock",
    };
  }

  const secretKey = process.env.STRIPE_SECRET_KEY ?? "";
  if (!secretKey) {
    throw new StripePreEffectError(
      "STRIPE_SECRET_KEY is required when MOCK_STRIPE=false.",
      400,
    );
  }
  if (secretKey.startsWith("sk_live_") && process.env.ALLOW_LIVE_STRIPE !== "true") {
    throw new StripePreEffectError(
      "Refusing sk_live_ key unless ALLOW_LIVE_STRIPE=true is explicitly set.",
      400,
    );
  }

  const form = new URLSearchParams({
    charge: req.chargeId,
    amount: String(req.amountCents),
  });
  if (req.reason) {
    form.set("reason", req.reason);
  }

  const res = await fetch("https://api.stripe.com/v1/refunds", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": req.idempotencyKey,
    },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  });

  const data = (await res.json()) as { id?: string; status?: string; error?: { message?: string } };
  if (!res.ok) {
    const msg = data?.error?.message ?? `Stripe returned HTTP ${res.status}`;
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new StripePreEffectError(msg, res.status);
    }
    throw new Error(`Stripe uncertain failure (${res.status}): ${msg}`);
  }

  return {
    id: data.id ?? `re_stripe_${randomUUID().slice(0, 8)}`,
    charge: req.chargeId,
    amountCents: req.amountCents,
    status: data.status === "pending" ? "pending" : "succeeded",
    mode: "stripe_test_api",
  };
}
