import {
  amount,
  serializeMicroMoney,
  type DimensionKey,
  type GarditConfig,
  type GarditReceipt,
  type WindowUnit,
} from "gardit";
import type { PgPool } from "gardit/postgres";
import type { RedisEvalClient } from "gardit/redis";
import type { ApiKeyRecord } from "./auth.js";

export interface SerializedBucketLimit {
  readonly dimension: DimensionKey;
  readonly window: WindowUnit;
  readonly maxAmount: { readonly microAmount: string; readonly currency: string } | null;
  readonly maxCount: number | null;
}

export interface SerializedLimits {
  readonly perAction: { readonly microAmount: string; readonly currency: string } | null;
  readonly buckets: readonly SerializedBucketLimit[];
}

export function serializeLimits(limits: GarditConfig["limits"]): SerializedLimits {
  return {
    perAction: limits.perAction ? serializeMicroMoney(limits.perAction) : null,
    buckets: (limits.buckets ?? []).map((b) => ({
      dimension: b.dimension,
      window: b.window,
      maxAmount: b.maxAmount ? serializeMicroMoney(b.maxAmount) : null,
      maxCount: b.maxCount ?? null,
    })),
  };
}

export function deserializeLimits(serialized: SerializedLimits): GarditConfig["limits"] {
  return {
    ...(serialized.perAction
      ? {
          perAction: amount(serialized.perAction.microAmount, {
            currency: serialized.perAction.currency,
            decimals: 6,
          }),
        }
      : {}),
    buckets: (serialized.buckets ?? []).map((b) => ({
      dimension: b.dimension,
      window: b.window,
      ...(b.maxAmount
        ? {
            maxAmount: amount(b.maxAmount.microAmount, {
              currency: b.maxAmount.currency,
              decimals: 6,
            }),
          }
        : {}),
      ...(b.maxCount !== null && b.maxCount !== undefined ? { maxCount: b.maxCount } : {}),
    })),
  };
}

export interface ControlPlaneStateStore {
  listApiKeys(): Promise<readonly ApiKeyRecord[]>;
  saveApiKey(record: ApiKeyRecord): Promise<void>;
  revokeApiKey(id: string, revokedAtMs: number): Promise<void>;
  getPolicyLimits(): Promise<SerializedLimits | null>;
  savePolicyLimits(limits: SerializedLimits): Promise<void>;
  listReceipts(limit?: number): Promise<readonly GarditReceipt[]>;
  appendReceipt(receipt: GarditReceipt): Promise<void>;
}

export class MemoryControlPlaneStateStore implements ControlPlaneStateStore {
  private readonly keys = new Map<string, ApiKeyRecord>();
  private policyLimits: SerializedLimits | null = null;
  private readonly receipts: GarditReceipt[] = [];

  async listApiKeys(): Promise<readonly ApiKeyRecord[]> {
    return Array.from(this.keys.values());
  }

  async saveApiKey(record: ApiKeyRecord): Promise<void> {
    this.keys.set(record.id, record);
  }

  async revokeApiKey(id: string, revokedAtMs: number): Promise<void> {
    const existing = this.keys.get(id);
    if (existing) {
      this.keys.set(id, { ...existing, revokedAtMs });
    }
  }

  async getPolicyLimits(): Promise<SerializedLimits | null> {
    return this.policyLimits;
  }

  async savePolicyLimits(limits: SerializedLimits): Promise<void> {
    this.policyLimits = limits;
  }

  async listReceipts(limit = 5000): Promise<readonly GarditReceipt[]> {
    if (this.receipts.length <= limit) return [...this.receipts];
    return this.receipts.slice(this.receipts.length - limit);
  }

  async appendReceipt(receipt: GarditReceipt): Promise<void> {
    this.receipts.push(receipt);
  }
}

export class PostgresControlPlaneStateStore implements ControlPlaneStateStore {
  private readonly pool: PgPool;

  constructor(pool: PgPool) {
    this.pool = pool;
  }

  async listApiKeys(): Promise<readonly ApiKeyRecord[]> {
    const res = await this.pool.query<{
      id: string;
      role: "agent" | "admin";
      label: string;
      agent_id: string | null;
      key_hash: string;
      prefix: string;
      created_at_ms: string | number;
      revoked_at_ms: string | number | null;
    }>(
      `SELECT id, role, label, agent_id, key_hash, prefix, created_at_ms::TEXT, revoked_at_ms::TEXT
       FROM gardit_api_keys
       ORDER BY created_at_ms ASC`,
    );
    return res.rows.map((r) => ({
      id: r.id,
      role: r.role,
      label: r.label,
      ...(r.agent_id ? { agentId: r.agent_id } : {}),
      keyHash: r.key_hash,
      prefix: r.prefix,
      createdAtMs: Number(r.created_at_ms),
      ...(r.revoked_at_ms !== null && r.revoked_at_ms !== undefined
        ? { revokedAtMs: Number(r.revoked_at_ms) }
        : {}),
    }));
  }

  async saveApiKey(record: ApiKeyRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO gardit_api_keys
       (id, role, label, agent_id, key_hash, prefix, created_at_ms, revoked_at_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        record.id,
        record.role,
        record.label,
        record.agentId ?? null,
        record.keyHash,
        record.prefix,
        String(record.createdAtMs),
        record.revokedAtMs !== undefined ? String(record.revokedAtMs) : null,
      ],
    );
  }

  async revokeApiKey(id: string, revokedAtMs: number): Promise<void> {
    await this.pool.query(
      `UPDATE gardit_api_keys SET revoked_at_ms = $2 WHERE id = $1`,
      [id, String(revokedAtMs)],
    );
  }

  async getPolicyLimits(): Promise<SerializedLimits | null> {
    const res = await this.pool.query<{ limits: SerializedLimits }>(
      `SELECT limits FROM gardit_policies WHERE id = 'default'`,
    );
    return res.rows[0]?.limits ?? null;
  }

  async savePolicyLimits(limits: SerializedLimits): Promise<void> {
    await this.pool.query(
      `INSERT INTO gardit_policies (id, limits, updated_at)
       VALUES ('default', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET limits = EXCLUDED.limits, updated_at = NOW()`,
      [JSON.stringify(limits)],
    );
  }

  async listReceipts(limit = 5000): Promise<readonly GarditReceipt[]> {
    const res = await this.pool.query<{ receipt: GarditReceipt }>(
      `SELECT receipt FROM (
         SELECT seq, receipt FROM gardit_receipts ORDER BY seq DESC LIMIT $1
       ) sub ORDER BY seq ASC`,
      [limit],
    );
    return res.rows.map((r) => r.receipt);
  }

  async appendReceipt(receipt: GarditReceipt): Promise<void> {
    await this.pool.query(
      `INSERT INTO gardit_receipts (receipt_id, receipt)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (receipt_id) DO NOTHING`,
      [receipt.receiptId, JSON.stringify(receipt)],
    );
  }
}

export class RedisControlPlaneStateStore implements ControlPlaneStateStore {
  private readonly client: RedisEvalClient;
  private readonly prefix: string;
  private readonly maxReceipts: number;

  constructor(
    client: RedisEvalClient,
    options: { prefix?: string; maxReceipts?: number } = {},
  ) {
    this.client = client;
    this.prefix = options.prefix ?? "{gardit}";
    this.maxReceipts = options.maxReceipts ?? 10_000;
  }

  private keysHash(): string {
    return `${this.prefix}:cp:keys`;
  }

  private policyKey(): string {
    return `${this.prefix}:cp:policy`;
  }

  private receiptsListKey(): string {
    return `${this.prefix}:cp:receipts`;
  }

  async listApiKeys(): Promise<readonly ApiKeyRecord[]> {
    const raw = (await this.client.eval(
      `return redis.call('HVALS', KEYS[1])`,
      1,
      this.keysHash(),
    )) as string[];
    return (raw ?? []).map((entry) => JSON.parse(entry) as ApiKeyRecord);
  }

  async saveApiKey(record: ApiKeyRecord): Promise<void> {
    await this.client.eval(
      `redis.call('HSET', KEYS[1], ARGV[1], ARGV[2]); return 1`,
      1,
      this.keysHash(),
      record.id,
      JSON.stringify(record),
    );
  }

  async revokeApiKey(id: string, revokedAtMs: number): Promise<void> {
    const LUA = `
      local raw = redis.call('HGET', KEYS[1], ARGV[1])
      if not raw then return 0 end
      local rec = cjson.decode(raw)
      rec.revokedAtMs = tonumber(ARGV[2])
      redis.call('HSET', KEYS[1], ARGV[1], cjson.encode(rec))
      return 1
    `;
    await this.client.eval(LUA, 1, this.keysHash(), id, revokedAtMs);
  }

  async getPolicyLimits(): Promise<SerializedLimits | null> {
    const raw = await this.client.eval(`return redis.call('GET', KEYS[1])`, 1, this.policyKey());
    if (!raw) return null;
    return JSON.parse(String(raw)) as SerializedLimits;
  }

  async savePolicyLimits(limits: SerializedLimits): Promise<void> {
    await this.client.eval(
      `redis.call('SET', KEYS[1], ARGV[1]); return 1`,
      1,
      this.policyKey(),
      JSON.stringify(limits),
    );
  }

  async listReceipts(limit = 5000): Promise<readonly GarditReceipt[]> {
    const start = -Math.max(1, limit);
    const raw = (await this.client.eval(
      `return redis.call('LRANGE', KEYS[1], tonumber(ARGV[1]), -1)`,
      1,
      this.receiptsListKey(),
      start,
    )) as string[];
    return (raw ?? []).map((entry) => JSON.parse(entry) as GarditReceipt);
  }

  async appendReceipt(receipt: GarditReceipt): Promise<void> {
    const LUA = `
      redis.call('RPUSH', KEYS[1], ARGV[1])
      redis.call('LTRIM', KEYS[1], -tonumber(ARGV[2]), -1)
      return 1
    `;
    await this.client.eval(LUA, 1, this.receiptsListKey(), JSON.stringify(receipt), this.maxReceipts);
  }
}
