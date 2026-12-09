import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createGardit,
  StoreUnavailableError,
  usd,
} from "../../packages/gardit/src/index.js";
import { PostgresStore, type PgPool } from "../../packages/gardit/src/stores/postgres.js";
import { RedisStore, type RedisEvalClient } from "../../packages/gardit/src/stores/redis.js";
import {
  createGarditServer,
  PostgresControlPlaneStateStore,
  RedisControlPlaneStateStore,
} from "../../packages/server/src/index.js";

const POSTGRES_URL = process.env.GARDIT_TEST_POSTGRES_URL;
const REDIS_URL = process.env.GARDIT_TEST_REDIS_URL;

async function dynamicImport<T>(modName: string): Promise<T> {
  return (await import(/* @vite-ignore */ modName)) as T;
}

describe.skipIf(!POSTGRES_URL)("Live Postgres integration & chaos tests", () => {
  let pool: PgPool & { end(): Promise<void> };
  let pgStore: PostgresStore;

  beforeAll(async () => {
    const pgMod = await dynamicImport<{ Pool: new (opts: { connectionString: string }) => PgPool & { end(): Promise<void> } }>("pg");
    pool = new pgMod.Pool({ connectionString: POSTGRES_URL! });
    pgStore = new PostgresStore(pool);
  });

  afterAll(async () => {
    if (pool) await pool.end();
  });

  it("runs concurrent advisory-locked migrations cleanly and passes healthCheck", async () => {
    const [v1, v2] = await Promise.all([pgStore.migrate(), pgStore.migrate()]);
    expect(v1).toBe(2);
    expect(v2).toBe(2);
    const health = await pgStore.healthCheck();
    expect(health.ok).toBe(true);
    expect(health.store).toBe("postgres");
    expect(health.schemaVersion).toBe(2);
  });

  it("enforces $0.00 overspend under 100 concurrent calls against live Postgres", async () => {
    const scope = `pg_chaos_${Date.now()}`;
    const fw = createGardit({
      store: pgStore,
      limits: {
        buckets: [{ dimension: "agent", window: "day", maxAmount: usd("100.00") }],
      },
    });

    let committed = 0;
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        fw
          .guard(
            "chaos:pay",
            {
              extract: () => ({
                action: "chaos:pay",
                rail: "stripe",
                amount: usd("1.50"),
                idempotencyKey: `${scope}_${i}`,
                dimensions: { agent: scope },
              }),
            },
            async () => ({ ok: true }),
          )(undefined)
          .then(() => {
            committed += 1;
          })
          .catch(() => undefined),
      ),
    );
    expect(committed).toBe(66);
  });

  it("reaps expired leases in Postgres and blocks another agent from settling across server restart", async () => {
    const agentKeyPepper = "live-pg-pepper";
    const adminKey = "grdt_admin_pg_chaos_0001";
    const stateStore = new PostgresControlPlaneStateStore(pool);

    // Lease expiry reaping test
    const scope = `pg_ttl_${Date.now()}`;
    const fw = createGardit({
      store: pgStore,
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("100.00") }] },
      factBinding: { reservationLeaseTtlMs: 300 },
    });
    const h1 = await fw.authorize({
      action: "ttl:test",
      rail: "stripe",
      amount: usd("100.00"),
      dimensions: { agent: scope },
    });
    expect(h1.reservationId).toBeTruthy();
    await expect(
      fw.authorize({ action: "ttl:test", rail: "stripe", amount: usd("10.00"), dimensions: { agent: scope } }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    const h2 = await fw.authorize({
      action: "ttl:test",
      rail: "stripe",
      amount: usd("10.00"),
      dimensions: { agent: scope },
    });
    await h2.release("cleanup");

    // Restart-safe server + cross-agent ownership
    const srv1 = createGarditServer({
      store: pgStore,
      stateStore,
      keyPepper: agentKeyPepper,
      adminPassword: "pw",
      limits: { perAction: usd("50.00"), buckets: [{ dimension: "agent", window: "day", maxAmount: usd("200.00") }] },
      bootstrapAdminKeys: [{ rawKey: adminKey, label: "admin" }],
    });
    const b1 = await srv1.listen(0, "127.0.0.1");

    const k1Res = await fetch(`${b1.url}/v1/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "agent", label: "pg-a", agentId: `pg_a_${Date.now()}` }),
    });
    const k1 = ((await k1Res.json()) as { rawKey: string }).rawKey;

    const k2Res = await fetch(`${b1.url}/v1/keys`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
      body: JSON.stringify({ role: "agent", label: "pg-b", agentId: `pg_b_${Date.now()}` }),
    });
    const k2 = ((await k2Res.json()) as { rawKey: string }).rawKey;

    const authRes = await fetch(`${b1.url}/v1/authorize`, {
      method: "POST",
      headers: { authorization: `Bearer ${k1}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "pg:refund",
        rail: "stripe",
        amount: { currency: "USD", microAmount: "15000000" },
        idempotencyKey: `pg_restart_${Date.now()}`,
        dimensions: {},
      }),
    });
    const { reservationId } = (await authRes.json()) as { reservationId: string };
    await srv1.close();

    const srv2 = createGarditServer({
      store: pgStore,
      stateStore,
      keyPepper: agentKeyPepper,
      adminPassword: "pw",
      limits: { perAction: usd("50.00"), buckets: [{ dimension: "agent", window: "day", maxAmount: usd("200.00") }] },
      bootstrapAdminKeys: [{ rawKey: adminKey, label: "admin" }],
    });
    const b2 = await srv2.listen(0, "127.0.0.1");
    try {
      const badSettle = await fetch(`${b2.url}/v1/settle`, {
        method: "POST",
        headers: { authorization: `Bearer ${k2}`, "content-type": "application/json" },
        body: JSON.stringify({ reservationId }),
      });
      expect(badSettle.status).toBe(403);

      const goodSettle = await fetch(`${b2.url}/v1/settle`, {
        method: "POST",
        headers: { authorization: `Bearer ${k1}`, "content-type": "application/json" },
        body: JSON.stringify({ reservationId }),
      });
      expect(goodSettle.status).toBe(200);
    } finally {
      await srv2.close();
    }
  });

  it("fails closed with StoreUnavailableError and /readyz 503 when Postgres is unreachable", async () => {
    const pgMod = await dynamicImport<{
      Pool: new (opts: Record<string, unknown>) => PgPool & {
        end(): Promise<void>;
        on(e: string, cb: () => void): void;
      };
    }>("pg");
    const deadPool = new pgMod.Pool({
      connectionString: "postgres://gardit:gardit@127.0.0.1:1/gardit",
      connectionTimeoutMillis: 300,
    });
    deadPool.on("error", () => {});
    const deadStore = new PostgresStore(deadPool);
    const deadFw = createGardit({ store: deadStore, limits: { buckets: [] } });
    await expect(
      deadFw.authorize({ action: "pay", rail: "stripe", amount: usd("5.00"), dimensions: {} }),
    ).rejects.toThrow(StoreUnavailableError);

    const srv = createGarditServer({ store: deadStore, adminPassword: "pw" });
    const bound = await srv.listen(0, "127.0.0.1");
    try {
      const r = await fetch(`${bound.url}/readyz`);
      expect(r.status).toBe(503);
    } finally {
      await srv.close();
      await deadPool.end();
    }
  });
});

describe.skipIf(!REDIS_URL)("Live Redis integration & chaos tests", () => {
  let redis: RedisEvalClient & { quit(): Promise<unknown> };
  let redisStore: RedisStore;
  const prefix = `{gardit_test_${Date.now()}}`;

  beforeAll(async () => {
    const ioMod = await dynamicImport<{ default: new (url: string) => RedisEvalClient & { quit(): Promise<unknown> } }>("ioredis");
    redis = new ioMod.default(REDIS_URL!);
    redisStore = new RedisStore(redis, { prefix });
  });

  afterAll(async () => {
    if (redis) await redis.quit();
  });

  it("passes live healthCheck, 100-concurrency cap, lease expiry reaping, and server restart persistence", async () => {
    expect((await redisStore.healthCheck()).ok).toBe(true);

    // 100-concurrency $100 cap
    const scope = `rd_chaos_${Date.now()}`;
    const fw = createGardit({
      store: redisStore,
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("100.00") }] },
    });
    let committed = 0;
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        fw
          .guard(
            "chaos:pay",
            {
              extract: () => ({
                action: "chaos:pay",
                rail: "stripe",
                amount: usd("1.50"),
                idempotencyKey: `${scope}_${i}`,
                dimensions: { agent: scope },
              }),
            },
            async () => ({ ok: true }),
          )(undefined)
          .then(() => {
            committed += 1;
          })
          .catch(() => undefined),
      ),
    );
    expect(committed).toBe(66);

    // Lease expiry reaping via ZSET members
    const ttlScope = `rd_ttl_${Date.now()}`;
    const ttlFw = createGardit({
      store: redisStore,
      limits: { buckets: [{ dimension: "agent", window: "day", maxAmount: usd("100.00") }] },
      factBinding: { reservationLeaseTtlMs: 300 },
    });
    await ttlFw.authorize({
      action: "ttl:test",
      rail: "stripe",
      amount: usd("100.00"),
      dimensions: { agent: ttlScope },
    });
    await expect(
      ttlFw.authorize({ action: "ttl:test", rail: "stripe", amount: usd("10.00"), dimensions: { agent: ttlScope } }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 400));
    const hAfterReap = await ttlFw.authorize({
      action: "ttl:test",
      rail: "stripe",
      amount: usd("10.00"),
      dimensions: { agent: ttlScope },
    });
    await hAfterReap.release("cleanup");

    // Restart-safe server + RedisControlPlaneStateStore
    const stateStore = new RedisControlPlaneStateStore(redis, { prefix });
    const keyPepper = "live-redis-pepper";
    const adminKey = "grdt_admin_rd_chaos_0001";

    const srv1 = createGarditServer({
      store: redisStore,
      stateStore,
      keyPepper,
      adminPassword: "pw",
      limits: { perAction: usd("50.00"), buckets: [{ dimension: "agent", window: "day", maxAmount: usd("200.00") }] },
      bootstrapAdminKeys: [{ rawKey: adminKey, label: "admin" }],
    });
    const b1 = await srv1.listen(0, "127.0.0.1");
    const k1 = ((await (
      await fetch(`${b1.url}/v1/keys`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: JSON.stringify({ role: "agent", label: "rd-a", agentId: `rd_a_${Date.now()}` }),
      })
    ).json()) as { rawKey: string }).rawKey;

    const authRes = await fetch(`${b1.url}/v1/authorize`, {
      method: "POST",
      headers: { authorization: `Bearer ${k1}`, "content-type": "application/json" },
      body: JSON.stringify({
        action: "rd:refund",
        rail: "stripe",
        amount: { currency: "USD", microAmount: "15000000" },
        idempotencyKey: `rd_restart_${Date.now()}`,
        dimensions: {},
      }),
    });
    const { reservationId } = (await authRes.json()) as { reservationId: string };
    await srv1.close();

    const srv2 = createGarditServer({
      store: redisStore,
      stateStore,
      keyPepper,
      adminPassword: "pw",
      limits: { perAction: usd("50.00"), buckets: [{ dimension: "agent", window: "day", maxAmount: usd("200.00") }] },
      bootstrapAdminKeys: [{ rawKey: adminKey, label: "admin" }],
    });
    const b2 = await srv2.listen(0, "127.0.0.1");
    try {
      const settleOk = await fetch(`${b2.url}/v1/settle`, {
        method: "POST",
        headers: { authorization: `Bearer ${k1}`, "content-type": "application/json" },
        body: JSON.stringify({ reservationId }),
      });
      expect(settleOk.status).toBe(200);
    } finally {
      await srv2.close();
    }
  });

  it("fails closed with StoreUnavailableError and /readyz 503 when Redis is unreachable", async () => {
    const ioMod = await dynamicImport<{
      default: new (url: string, opts: Record<string, unknown>) => RedisEvalClient & {
        disconnect(): void;
        on(e: string, cb: () => void): void;
      };
    }>("ioredis");
    const deadRedis = new ioMod.default("redis://127.0.0.1:1", {
      connectTimeout: 300,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
      enableOfflineQueue: false,
    });
    deadRedis.on("error", () => {});
    const deadStore = new RedisStore(deadRedis, { prefix: `{dead_${Date.now()}}` });
    const deadFw = createGardit({ store: deadStore, limits: { buckets: [] } });
    await expect(
      deadFw.authorize({ action: "pay", rail: "stripe", amount: usd("5.00"), dimensions: {} }),
    ).rejects.toThrow(StoreUnavailableError);

    const srv = createGarditServer({ store: deadStore, adminPassword: "pw" });
    const bound = await srv.listen(0, "127.0.0.1");
    try {
      const r = await fetch(`${bound.url}/readyz`);
      expect(r.status).toBe(503);
    } finally {
      await srv.close();
      deadRedis.disconnect();
    }
  });
});
