import { MemoryStore, usd, type StoreAdapter } from "gardit";
import { PostgresStore, type PgPool } from "gardit/postgres";
import { RedisStore, type RedisEvalClient } from "gardit/redis";
import { createGarditServer } from "./server.js";

async function loadOptionalModule<T>(specifier: string): Promise<T> {
  // Indirection keeps optional peer dependencies typecheck-clean when not installed locally
  return (await import(/* @vite-ignore */ specifier)) as T;
}

async function resolveStore(): Promise<StoreAdapter> {
  const pgUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;

  if (pgUrl) {
    const pgMod = await loadOptionalModule<{ Pool: new (opts: { connectionString: string }) => PgPool }>("pg");
    const pool = new pgMod.Pool({ connectionString: pgUrl });
    const pgStore = new PostgresStore(pool);
    await pgStore.migrate();
    console.error("[gardit-server] Using PostgresStore (normalized indexed ledger)");
    return pgStore;
  }

  if (redisUrl) {
    const ioMod = await loadOptionalModule<{ default: new (url: string) => RedisEvalClient }>("ioredis");
    const client = new ioMod.default(redisUrl);
    console.error("[gardit-server] Using RedisStore (atomic Lua EVAL)");
    return new RedisStore(client);
  }

  console.error("[gardit-server] Using in-process MemoryStore (set DATABASE_URL or REDIS_URL for production)");
  return new MemoryStore();
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? "0.0.0.0";
  const adminPassword = process.env.GARDIT_ADMIN_PASSWORD ?? "gardit-dev-admin";
  if (!process.env.GARDIT_ADMIN_PASSWORD) {
    console.error("[gardit-server] WARNING: GARDIT_ADMIN_PASSWORD not set; using dev default 'gardit-dev-admin'");
  }

  const store = await resolveStore();
  const instance = createGarditServer({
    store,
    adminPassword,
    cookieSecret: process.env.GARDIT_COOKIE_SECRET,
    keyPepper: process.env.GARDIT_KEY_PEPPER,
    secureCookies: process.env.GARDIT_SECURE_COOKIE === "true",
    signingKeyPem: process.env.GARDIT_SIGNING_KEY_PEM,
    limits: {
      perAction: usd(process.env.GARDIT_DEFAULT_PER_ACTION_USD ?? "500.00"),
      buckets: [
        {
          dimension: "agent",
          window: "day",
          maxAmount: usd(process.env.GARDIT_DEFAULT_AGENT_DAILY_USD ?? "2000.00"),
          maxCount: Number(process.env.GARDIT_DEFAULT_AGENT_DAILY_COUNT ?? 500),
        },
      ],
    },
    approval: {
      above: usd(process.env.GARDIT_DEFAULT_APPROVAL_ABOVE_USD ?? "250.00"),
    },
    bootstrapAgentKeys: process.env.GARDIT_BOOTSTRAP_AGENT_KEY
      ? [
          {
            rawKey: process.env.GARDIT_BOOTSTRAP_AGENT_KEY,
            label: "bootstrap-agent",
            agentId: process.env.GARDIT_BOOTSTRAP_AGENT_ID ?? "default-agent",
          },
        ]
      : undefined,
    bootstrapAdminKeys: process.env.GARDIT_BOOTSTRAP_ADMIN_KEY
      ? [{ rawKey: process.env.GARDIT_BOOTSTRAP_ADMIN_KEY, label: "bootstrap-admin" }]
      : undefined,
  });

  const bound = await instance.listen(port, host);
  console.error(`[gardit-server] Control Plane listening on ${bound.url}`);
}

void main();
