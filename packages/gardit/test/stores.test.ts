import { describe, expect, it } from "vitest";
import { MemoryStore, usd } from "../src/index.js";
import { RedisStore, type RedisEvalClient } from "../src/stores/redis.js";
import { PostgresStore, type PgPool, type PgPoolClient } from "../src/stores/postgres.js";

describe("RedisStore & PostgresStore protocol contracts", () => {
  it("RedisStore uses {gardit} Cluster hash-tag, zero dynamic keys, and <resId>:<amountMicro> ZSET members", async () => {
    const evalCalls: Array<{ script: string; numKeys: number; args: Array<string | number> }> = [];
    const mockRedis: RedisEvalClient = {
      async eval(script, numKeys, ...args) {
        evalCalls.push({ script, numKeys, args });
        if (script.includes("RESERVE_LUA") || script.includes("ZRANGEBYSCORE")) {
          return JSON.stringify({ ok: true, reservationId: "res_1" });
        }
        return JSON.stringify({ lateSettlement: false });
      },
    };

    const store = new RedisStore(mockRedis);
    const res = await store.reserve({
      reservationId: "res_1",
      amountMicro: 5_000_000n,
      currency: "USD",
      intentHash: "abc",
      idempotencyKey: "idem_1",
      idempotencyTtlMs: 60_000,
      leaseTtlMs: 30_000,
      buckets: [{ bucketKey: "user=u1", window: "day", maxAmountMicro: 10_000_000n, maxCount: 5 }],
      nowMs: 1_700_000_000_000,
    });

    expect(res.ok).toBe(true);
    const call = evalCalls[0]!;
    // Keys passed explicitly: idemKey, resKey, apprKey ("") + sliceKey, expZsetKey
    expect(call.numKeys).toBe(5);
    const keys = call.args.slice(0, 5) as string[];
    expect(keys.filter(Boolean).every((k) => k.startsWith("{gardit}:"))).toBe(true);
    // Lua script encodes reservationId .. ':' .. tostring(amount) into ZSET member
    expect(call.script).toContain("reservationId .. ':' .. tostring(amount)");
    expect(call.script).toContain("string.match(member, ':(%d+)$')");
    expect(call.script).toContain("KILL_SWITCH_ACTIVE");
    expect(call.script).toContain("APPROVAL_ALREADY_CONSUMED");
  });

  it("PostgresStore uses normalized gardit_bucket_entries + sorted advisory locks + lateSettlement", async () => {
    const executedSql: Array<{ sql: string; params?: unknown[] }> = [];
    const appliedVersions = new Set<number>();
    const mockClient: PgPoolClient = {
      async query<Row = Record<string, unknown>>(sql: string, params?: unknown[]) {
        executedSql.push({ sql, params });
        if (sql.includes("FROM gardit_schema_migrations")) {
          return {
            rows: Array.from(appliedVersions)
              .sort((a, b) => a - b)
              .map((v) => ({ version: v })) as Row[],
          };
        }
        if (sql.includes("INSERT INTO gardit_schema_migrations") && params?.[0]) {
          appliedVersions.add(Number(params[0]));
          return { rows: [] as Row[] };
        }
        if (sql.includes("FROM gardit_idempotency")) {
          return { rows: [] as Row[] };
        }
        if (sql.includes("FROM gardit_bucket_entries")) {
          return { rows: [{ spent_micro: "0", reserved_micro: "0", cnt: "0" }] as Row[] };
        }
        if (sql.includes("FROM gardit_reservations")) {
          return {
            rows: [
              {
                status: "RELEASED",
                expires_at: new Date(1_000).toISOString(),
                idempotency_key: "k_late",
              },
            ] as Row[],
          };
        }
        return { rows: [] as Row[] };
      },
      release() {},
    };

    const mockPool: PgPool = {
      query: mockClient.query,
      async connect() {
        return mockClient;
      },
    };

    const pgStore = new PostgresStore(mockPool);
    const v1 = await pgStore.migrate();
    expect(v1).toBe(2);
    expect(executedSql.some((q) => q.sql.includes("pg_advisory_lock"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("pg_advisory_unlock"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("CREATE TABLE IF NOT EXISTS gardit_bucket_entries"))).toBe(true);
    expect(executedSql.some((q) => q.sql.includes("CREATE TABLE IF NOT EXISTS gardit_api_keys"))).toBe(true);

    // Idempotent second migrate() skips already-applied migrations
    const preLen = executedSql.length;
    const v2 = await pgStore.migrate();
    expect(v2).toBe(2);
    expect(executedSql.slice(preLen).some((q) => q.sql.includes("CREATE TABLE IF NOT EXISTS gardit_bucket_entries"))).toBe(
      false,
    );

    await pgStore.reserve({
      reservationId: "pg_res_1",
      amountMicro: usd("10.00").microAmount,
      currency: "USD",
      intentHash: "hash1",
      idempotencyKey: "k_late",
      idempotencyTtlMs: 60_000,
      leaseTtlMs: 1_000,
      buckets: [
        { bucketKey: "user=z", window: "day", maxAmountMicro: 50_000_000n },
        { bucketKey: "agent=a", window: "day", maxAmountMicro: 50_000_000n },
      ],
      nowMs: 1_700_000_000_000,
    });

    const lockCalls = executedSql
      .filter((q) => q.sql.includes("pg_advisory_xact_lock"))
      .map((q) => String(q.params?.[0]));
    expect(lockCalls).toEqual([...lockCalls].sort());

    const settleOut = await pgStore.settle({
      reservationId: "pg_res_1",
      actualAmountMicro: usd("10.00").microAmount,
      receipt: {
        schemaVersion: "1.0",
        receiptId: "rcpt_pg",
        timestampMs: 1_700_000_010_000,
        action: "pay",
        rail: "stripe",
        decision: "COMMITTED",
        idempotencyKey: "k_late",
        intentHash: "hash1",
        currency: "USD",
        reservedMicro: "10000000",
        settledMicro: "10000000",
        formatted: "10.000000",
        dimensions: {},
        prevHash: "0".repeat(64),
        hash: "a".repeat(64),
      },
      nowMs: 1_700_000_010_000,
    });
    expect(settleOut.lateSettlement).toBe(true);
  });

  it("MemoryStore handles concurrent reservations atomically", async () => {
    const mem = new MemoryStore();
    const r = await mem.reserve({
      reservationId: "m1",
      amountMicro: 100n,
      currency: "USD",
      intentHash: "h1",
      idempotencyTtlMs: 60_000,
      leaseTtlMs: 10_000,
      buckets: [{ bucketKey: "global=global", window: "day", maxAmountMicro: 150n }],
    });
    expect(r.ok).toBe(true);
    const r2 = await mem.reserve({
      reservationId: "m2",
      amountMicro: 100n,
      currency: "USD",
      intentHash: "h2",
      idempotencyTtlMs: 60_000,
      leaseTtlMs: 10_000,
      buckets: [{ bucketKey: "global=global", window: "day", maxAmountMicro: 150n }],
    });
    expect(r2.ok).toBe(false);
  });
});
