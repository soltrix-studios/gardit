# Stores & Concurrency

`gardit` exposes a unified `StoreAdapter` interface backed by three implementations (`MemoryStore`, `RedisStore`, and `PostgresStore`) so you can run identical policy logic in unit tests, single-process services, or multi-replica production clusters.

## 1. `MemoryStore` (Default In-Process Store)

Included in the root `gardit` export (`import { createGardit, MemoryStore } from "gardit"`).

- Zero external dependencies; ideal for local development, deterministic unit testing (`vitest`), and `npx gardit sim`.
- Implements full 4-state idempotency, reservation lease expiry sweeping, kill switches, approvals, and bucket spend/velocity tracking inside single-process Node memory.

## 2. `RedisStore` (`gardit/redis`)

Import from `"gardit/redis"` alongside your `ioredis` client instance:

```ts
import Redis from "ioredis";
import { createGardit, usd } from "gardit";
import { RedisStore } from "gardit/redis";

const redis = new Redis(process.env.REDIS_URL!);
const firewall = createGardit({
  store: new RedisStore(redis),
  limits: {
    perAction: usd("100.00"),
    buckets: [{ dimension: "agent", window: "day", maxAmount: usd("500.00"), maxCount: 50 }],
  },
});
```

Key design guarantees:

- **Single Atomic Lua (`EVAL`) Path:** Kill-switch checks (`global`, `agent`, `rail`, `merchant`), single-use approval verification, idempotency lookup, expired lease reaping, and multi-bucket reserve occur inside one atomic `RESERVE_LUA` execution.
- **Cluster-Safe `{gardit}` Hash Tags & Zero Dynamic Keys:** All keys passed to Lua share the `{gardit}` hash-tag prefix and are enumerated explicitly in `KEYS[]` (compatible with strict Redis ACLs, Valkey, and Redis Cluster without `CROSSSLOT` errors).
- **Exact ZSET Lease Expiry Reaping:** Active leases encode `<reservationId>:<amountMicro>` directly inside expiration ZSET members so expired capacity is reclaimed accurately without extra key lookups.

## 3. `PostgresStore` (`gardit/postgres`)

Import from `"gardit/postgres"` alongside your `pg` Pool:

```ts
import { Pool } from "pg";
import { createGardit, usd } from "gardit";
import { PostgresStore } from "gardit/postgres";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresStore(pool);
await store.migrate();

const firewall = createGardit({
  store,
  limits: {
    perAction: usd("100.00"),
    buckets: [{ dimension: "user", window: "day", maxAmount: usd("1000.00"), maxCount: 25 }],
  },
});
```

Key design guarantees:

- **Normalized Indexed Tables:** `store.migrate()` creates normalized tables (`gardit_bucket_entries`, `gardit_kill_switches`, `gardit_approvals`, plus reservation and idempotency tables) so spend aggregation uses indexed queries instead of `JSONB` table scans.
- **Deadlock-Free Sorted Advisory Locks:** Bucket locks acquire PostgreSQL advisory locks in sorted deterministic key order.
- **Late Settlement Reconciliation:** Supports settling higher actual post-authorization amounts cleanly (`lateSettlement: true`) when upstream provider fees exceed initial quotes.

## 4. Fail-Closed Store Behavior

When `RedisStore` or `PostgresStore` is unreachable or throws a driver error, `gardit` never fails open. Store errors wrap into `StoreUnavailableError` (`STORE_UNAVAILABLE`) and block execution.

## 5. 100-Concurrency Overspend Benchmark

Verified in [`benchmarks/concurrency-100.ts`](../benchmarks/concurrency-100.ts) (`$100.00` cap, `100` parallel `$1.50` calls):

```bash
pnpm bench
```

```text
Naive if (spent + amount <= cap) : committed=100/100 | blocked=0 | spent=$150.00 | OVERSPENT=$50.00
gardit atomic reserve->settle    : committed=66/100 | blocked=34 | spent=$99.00 | OVERSPENT=$0.00 | count=66
```
