import { usdCents } from "gardit";
import { createGarditClient } from "gardit/client";
import { executeStripeRefund, StripePreEffectError, type StripeRefundResult } from "./stripe.js";

export interface RefundInput {
  readonly invoiceId: string;
  readonly chargeId: string;
  readonly customerId: string;
  readonly amountCents: number;
  readonly approvalId?: string;
}

export interface GuardedRefundOutput {
  readonly reservationId: string;
  readonly intentHash: string;
  readonly receiptId: string;
  readonly decision: string;
  readonly refund: StripeRefundResult;
}

export function createRefundAgent(opts: { endpoint: string; apiKey: string }) {
  const firewall = createGarditClient({
    endpoint: opts.endpoint,
    apiKey: opts.apiKey,
    classifyError: (err) =>
      err instanceof StripePreEffectError ? "deterministic_pre_effect" : "ambiguous",
  });

  async function issueRefund(input: RefundInput): Promise<GuardedRefundOutput> {
    const idempotencyKey = `refund:${input.invoiceId}`;
    const handle = await firewall.authorize({
      action: "stripe:refund",
      rail: "stripe",
      amount: usdCents(input.amountCents),
      recipient: input.customerId,
      idempotencyKey,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      dimensions: {
        user: input.customerId,
        tool: "stripe:refund",
        rail: "stripe",
      },
      facts: {
        invoiceId: input.invoiceId,
        chargeId: input.chargeId,
      },
    });

    try {
      const refund = await executeStripeRefund({
        chargeId: input.chargeId,
        amountCents: input.amountCents,
        idempotencyKey,
      });
      const receipt = await handle.settle(undefined, refund.id);
      return {
        reservationId: handle.reservationId,
        intentHash: handle.intentHash,
        receiptId: receipt.receiptId,
        decision: receipt.decision,
        refund,
      };
    } catch (err) {
      if (err instanceof StripePreEffectError) {
        await handle.release(err.message);
      } else {
        await handle.markAmbiguous(err instanceof Error ? err.message : String(err));
      }
      throw err;
    }
  }

  return { firewall, issueRefund };
}
