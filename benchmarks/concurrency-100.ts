import { createGardit, MemoryStore, usd } from "../packages/gardit/dist/index.js";

const CAP_DOLLARS = 100.0;
const CALL_DOLLARS = 1.5;
const PARALLEL_CALLS = 100;
const PAYMENT_LATENCY_MS = 5;

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runNaiveBaseline(): Promise<{ committed: number; blocked: number; spentDollars: number }> {
  let spent = 0;
  let committed = 0;
  let blocked = 0;

  await Promise.all(
    Array.from({ length: PARALLEL_CALLS }, async () => {
      if (spent + CALL_DOLLARS > CAP_DOLLARS) {
        blocked++;
        return;
      }
      // Realistic async payment / network latency before updating spent
      await delay(PAYMENT_LATENCY_MS);
      spent += CALL_DOLLARS;
      committed++;
    }),
  );

  return { committed, blocked, spentDollars: Number(spent.toFixed(2)) };
}

async function runGarditFirewall(): Promise<{
  committed: number;
  blocked: number;
  spentDollars: number;
  finalCount: number;
}> {
  const store = new MemoryStore();
  const fw = createGardit({
    store,
    limits: {
      buckets: [{ dimension: "agent", window: "day", maxAmount: usd("100.00"), maxCount: 100 }],
    },
  });

  const pay = fw.guard(
    "benchmark:pay",
    {
      extract: (i: number) => ({
        action: "benchmark:pay",
        rail: "stripe",
        amount: usd("1.50"),
        idempotencyKey: `bench_${i}`,
        dimensions: { agent: "bench-agent" },
      }),
    },
    async () => {
      await delay(PAYMENT_LATENCY_MS);
      return true;
    },
  );

  let committed = 0;
  let blocked = 0;

  await Promise.all(
    Array.from({ length: PARALLEL_CALLS }, async (_, i) => {
      try {
        await pay(i);
        committed++;
      } catch {
        blocked++;
      }
    }),
  );

  const usage = await store.getUsage("agent=bench-agent", "day");
  return {
    committed,
    blocked,
    spentDollars: Number(usage.spentMicro) / 1_000_000,
    finalCount: usage.count,
  };
}

async function main() {
  const naive = await runNaiveBaseline();
  const gardit = await runGarditFirewall();

  const naiveOverspend = Math.max(0, naive.spentDollars - CAP_DOLLARS).toFixed(2);
  const garditOverspend = Math.max(0, gardit.spentDollars - CAP_DOLLARS).toFixed(2);

  console.log("=== 100-Concurrency Spend Cap Benchmark ($100.00 cap, 100 x $1.50 parallel calls) ===");
  console.log(
    `Naive if (spent + amount <= cap) : committed=${naive.committed}/100 | blocked=${naive.blocked} | spent=$${naive.spentDollars.toFixed(2)} | OVERSPENT=$${naiveOverspend}`,
  );
  console.log(
    `gardit atomic reserve->settle    : committed=${gardit.committed}/100 | blocked=${gardit.blocked} | spent=$${gardit.spentDollars.toFixed(2)} | OVERSPENT=$${garditOverspend} | count=${gardit.finalCount}`,
  );

  if (gardit.committed !== 66 || gardit.blocked !== 34 || gardit.spentDollars !== 99 || gardit.finalCount !== 66) {
    console.error("BENCHMARK ASSERTION FAILED");
    process.exit(1);
  }
}

void main();
