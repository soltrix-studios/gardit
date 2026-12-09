import { ApprovalRequiredError, GarditError } from "gardit";
import { createRefundAgent } from "./agent.js";

function readArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return fallback;
}

async function main(): Promise<void> {
  const endpoint = process.env.GARDIT_ENDPOINT ?? "http://127.0.0.1:8080";
  const apiKey = process.env.GARDIT_AGENT_KEY ?? "grdt_agent_example_refund_0001";

  const invoiceId = readArg("--invoice", `inv_${Date.now()}`)!;
  const chargeId = readArg("--charge", `ch_mock_${invoiceId}`)!;
  const customerId = readArg("--customer", "cus_alice_001")!;
  const amountCents = Number(readArg("--cents", "2500"));
  const approvalId = readArg("--approval");

  const { issueRefund } = createRefundAgent({ endpoint, apiKey });

  try {
    const out = await issueRefund({ invoiceId, chargeId, customerId, amountCents, approvalId });
    console.log(JSON.stringify({ ok: true, ...out }, null, 2));
  } catch (err) {
    if (err instanceof ApprovalRequiredError) {
      console.error(
        JSON.stringify(
          {
            ok: false,
            code: err.code,
            approvalId: err.approvalId,
            intentHash: err.intentHash,
            hint: `Approve ${err.approvalId} at ${endpoint} then re-run with --invoice ${invoiceId} --cents ${amountCents} --approval ${err.approvalId}`,
          },
          null,
          2,
        ),
      );
      process.exit(2);
    }
    if (err instanceof GarditError) {
      console.error(JSON.stringify(err.toJSON(), null, 2));
      process.exit(1);
    }
    throw err;
  }
}

void main();
