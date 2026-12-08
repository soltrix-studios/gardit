import { readFileSync } from "node:fs";
import { createGardit } from "./engine.js";
import { FactBindingError, GarditReplayError } from "./errors.js";
import { usd } from "./money.js";
import { verifyReceiptChain, type GarditReceipt } from "./receipts.js";

function printUsage(): void {
  console.log(`gardit CLI v0.1.1

Usage:
  gardit sim                                        Run deterministic policy & receipt simulation
  gardit verify-receipts <file.jsonl> [--pubkey f]  Verify hash chain (and optional Ed25519 signatures)
`);
}

async function runSim(): Promise<number> {
  const fw = createGardit({
    limits: {
      perAction: usd("50.00"),
      buckets: [{ dimension: "user", window: "day", maxAmount: usd("75.00"), maxCount: 5 }],
    },
    factBinding: {
      requireRecipient: true,
      allowedRecipients: ["cus_alice_123"],
      requireIdempotencyKey: true,
    },
  });

  const refund = fw.guard(
    "stripe:refund",
    {
      extract: (a: { id: string; customer: string; dollars: string }) => ({
        action: "stripe:refund",
        rail: "stripe",
        amount: usd(a.dollars),
        recipient: a.customer,
        idempotencyKey: `sim:${a.id}`,
        dimensions: { user: a.customer },
        facts: { invoiceId: a.id },
      }),
    },
    async (a) => ({ refunded: a.dollars, to: a.customer }),
  );

  console.log("1) Valid $40.00 refund to cus_alice_123...");
  await refund({ id: "inv_1", customer: "cus_alice_123", dollars: "40.00" });
  console.log("   PASS: Committed $40.00");

  console.log("2) Attempting $10.00 refund to spoofed recipient cus_evil_999...");
  try {
    await refund({ id: "inv_2", customer: "cus_evil_999", dollars: "10.00" });
    console.error("   UNEXPECTED PASS");
    return 1;
  } catch (err) {
    if (err instanceof FactBindingError) {
      console.log(`   BLOCKED (${err.checkId}): ${err.message}`);
    } else {
      throw err;
    }
  }

  console.log("3) Replaying idempotencyKey sim:inv_1...");
  try {
    await refund({ id: "inv_1", customer: "cus_alice_123", dollars: "40.00" });
    console.error("   UNEXPECTED PASS");
    return 1;
  } catch (err) {
    if (err instanceof GarditReplayError) {
      console.log(`   BLOCKED (${err.code}): originalReceiptId=${err.originalReceiptId}`);
    } else {
      throw err;
    }
  }

  const receipts = fw.getReceipts();
  const verification = verifyReceiptChain(receipts);
  console.log(
    `4) Receipt chain verified: ok=${verification.ok}, entries=${verification.count}, lastHash=${receipts[receipts.length - 1]?.hash.slice(0, 16)}...`,
  );
  return verification.ok ? 0 : 1;
}

function runVerifyReceipts(args: string[]): number {
  const filePath = args[0];
  if (!filePath) {
    console.error("Missing <file.jsonl> path");
    printUsage();
    return 1;
  }

  const pubFlagIdx = args.indexOf("--pubkey");
  const pubKeyPem =
    pubFlagIdx !== -1 && args[pubFlagIdx + 1]
      ? readFileSync(args[pubFlagIdx + 1]!, "utf8")
      : undefined;

  const lines = readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const receipts = lines.map((line) => JSON.parse(line) as GarditReceipt);
  const res = verifyReceiptChain(receipts, pubKeyPem);
  if (!res.ok) {
    console.error(`FAIL: ${res.error}`);
    return 1;
  }
  console.log(
    `OK: verified ${res.count} hash-chained receipts (${res.verifiedSignatures} Ed25519 signatures verified)`,
  );
  return 0;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    process.exitCode = 0;
    return;
  }
  if (cmd === "sim") {
    process.exitCode = await runSim();
    return;
  }
  if (cmd === "verify-receipts") {
    process.exitCode = runVerifyReceipts(rest);
    return;
  }
  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exitCode = 1;
}

void main();
