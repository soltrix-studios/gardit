import { MemoryStore, usd, type StoreAdapter } from "gardit";
import { PostgresStore, type PgPool } from "gardit/postgres";
import { RedisStore, type RedisEvalClient } from "gardit/redis";
import { createGarditServer } from "./server.js";
import type { WebhookEventType, WebhookTargetConfig } from "./webhooks.js";
import {
  MemoryControlPlaneStateStore,
  PostgresControlPlaneStateStore,
  RedisControlPlaneStateStore,
  type ControlPlaneStateStore,
} from "./state-store.js";

async function loadOptionalModule<T>(specifier: string): Promise<T> {
  // Indirection keeps optional peer dependencies typecheck-clean when not installed locally
  return (await import(/* @vite-ignore */ specifier)) as T;
}

async function resolveStores(): Promise<{ store: StoreAdapter; stateStore: ControlPlaneStateStore }> {
  const pgUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;

  if (pgUrl) {
    const pgMod = await loadOptionalModule<{
      Pool: new (opts: { connectionString: string }) => PgPool & { on?(event: string, cb: (err: Error) => void): void };
    }>("pg");
    const pool = new pgMod.Pool({ connectionString: pgUrl });
    pool.on?.("error", (err) => {
      console.error(`[gardit-server] Postgres pool error (fail-closed): ${err.message}`);
    });
    const pgStore = new PostgresStore(pool);
    const schemaVersion = await pgStore.migrate();
    console.error(`[gardit-server] Using PostgresStore (schema v${schemaVersion}, normalized indexed ledger)`);
    return {
      store: pgStore,
      stateStore: new PostgresControlPlaneStateStore(pool),
    };
  }

  if (redisUrl) {
    const ioMod = await loadOptionalModule<{
      default: new (url: string) => RedisEvalClient & { on?(event: string, cb: (err: Error) => void): void };
    }>("ioredis");
    const client = new ioMod.default(redisUrl);
    client.on?.("error", (err) => {
      console.error(`[gardit-server] Redis client error (fail-closed): ${err.message}`);
    });
    console.error("[gardit-server] Using RedisStore (atomic Lua EVAL)");
    console.error(
      "[gardit-server] NOTICE: Redis-only mode persists keys, policies, and capped receipts (10,000) in Redis. Enable Redis AOF/RDB or set DATABASE_URL (PostgreSQL) for unbounded durable audit logs.",
    );
    return {
      store: new RedisStore(client),
      stateStore: new RedisControlPlaneStateStore(client),
    };
  }

  console.error("[gardit-server] Using in-process MemoryStore (set DATABASE_URL or REDIS_URL for production)");
  return {
    store: new MemoryStore(),
    stateStore: new MemoryControlPlaneStateStore(),
  };
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST ?? "0.0.0.0";
  const adminPassword = process.env.GARDIT_ADMIN_PASSWORD ?? "gardit-dev-admin";
  if (!process.env.GARDIT_ADMIN_PASSWORD) {
    console.error("[gardit-server] WARNING: GARDIT_ADMIN_PASSWORD not set; using dev default 'gardit-dev-admin'");
  }

  const webhookUrls = (process.env.GARDIT_WEBHOOK_URL ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const webhookSecret = process.env.GARDIT_WEBHOOK_SECRET ?? "";
  const webhookEvents = (process.env.GARDIT_WEBHOOK_EVENTS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as WebhookEventType[];
  const webhooks: WebhookTargetConfig[] =
    webhookUrls.length > 0
      ? webhookUrls.map((url) => ({
          url,
          secret: webhookSecret,
          ...(webhookEvents.length > 0 ? { events: webhookEvents } : {}),
        }))
      : [];

  const { store, stateStore } = await resolveStores();
  const instance = createGarditServer({
    store,
    stateStore,
    adminPassword,
    cookieSecret: process.env.GARDIT_COOKIE_SECRET,
    keyPepper: process.env.GARDIT_KEY_PEPPER,
    metricsToken: process.env.GARDIT_METRICS_TOKEN,
    webhooks,
    webhookAllowInsecure: process.env.GARDIT_WEBHOOK_ALLOW_INSECURE === "true",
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
