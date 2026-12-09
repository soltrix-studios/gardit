import { GarditError, StoreUnavailableError } from "../errors.js";
import { redactValue, type GarditReceipt } from "../receipts.js";
import {
  getWindowBounds,
  type ApprovalRecord,
  type ApprovalStatus,
  type BucketUsage,
  type CreateApprovalRequest,
  type DecideApprovalRequest,
  type IdempotencyState,
  type KillSwitchRecord,
  type MarkAmbiguousRequest,
  type ReconcileRequest,
  type ReleaseRequest,
  type ReservationMetadata,
  type ReservationRecord,
  type ReserveOutcome,
  type ReserveRequest,
  type SettleOutcome,
  type SettleRequest,
  type StoreAdapter,
  type StoreHealthStatus,
  type WindowUnit,
} from "./types.js";

/** Duck-typed Postgres client/pool compatible with `pg` Pool & Client. */
export interface PgQueryResult<Row = Record<string, unknown>> {
  readonly rows: Row[];
}

export interface PgQueryable {
  query<Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PgQueryResult<Row>>;
}

export interface PgPoolClient extends PgQueryable {
  release(): void;
}

export interface PgPool extends PgQueryable {
  connect(): Promise<PgPoolClient>;
}

export interface PostgresMigration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const POSTGRES_MIGRATIONS: readonly PostgresMigration[] = [
  {
    version: 1,
    name: "001_initial_ledger",
    sql: `
CREATE TABLE IF NOT EXISTS gardit_reservations (
  id TEXT PRIMARY KEY,
  intent_hash TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_micro BIGINT NOT NULL,
  actual_micro BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gardit_bucket_entries (
  bucket_key TEXT NOT NULL,
  window_unit TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  reservation_id TEXT NOT NULL REFERENCES gardit_reservations(id) ON DELETE CASCADE,
  amount_micro BIGINT NOT NULL,
  actual_micro BIGINT NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (bucket_key, window_unit, window_start, reservation_id)
);

CREATE INDEX IF NOT EXISTS idx_gardit_bkt_lookup
  ON gardit_bucket_entries (bucket_key, window_unit, window_start, status);

CREATE TABLE IF NOT EXISTS gardit_idempotency (
  key TEXT PRIMARY KEY,
  intent_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  reservation_id TEXT,
  receipt JSONB,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gardit_kill_switches (
  scope TEXT PRIMARY KEY,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  reason TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gardit_approvals (
  approval_id TEXT PRIMARY KEY,
  intent_hash TEXT NOT NULL,
  agent_id TEXT,
  action TEXT NOT NULL,
  rail TEXT NOT NULL,
  amount_micro BIGINT NOT NULL,
  currency TEXT NOT NULL,
  recipient TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  decided_by TEXT,
  facts JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_gardit_approvals_status
  ON gardit_approvals (status, created_at DESC);
`,
  },
  {
    version: 2,
    name: "002_reservation_metadata_and_control_plane",
    sql: `
ALTER TABLE gardit_reservations ADD COLUMN IF NOT EXISTS agent_id TEXT;
ALTER TABLE gardit_reservations ADD COLUMN IF NOT EXISTS metadata JSONB;

CREATE TABLE IF NOT EXISTS gardit_api_keys (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  agent_id TEXT,
  key_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  revoked_at_ms BIGINT
);

CREATE TABLE IF NOT EXISTS gardit_policies (
  id TEXT PRIMARY KEY,
  limits JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS gardit_receipts (
  seq BIGSERIAL PRIMARY KEY,
  receipt_id TEXT NOT NULL UNIQUE,
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`,
  },
];

export class PostgresStore implements StoreAdapter {
  private readonly pool: PgPool;

  constructor(pool: PgPool) {
    this.pool = pool;
  }

  /**
   * Apply append-only versioned Postgres schema migrations under an advisory session lock
   * so multi-replica startups never race. Returns the highest applied schema version.
   */
  async migrate(): Promise<number> {
    const client = await this.pool.connect();
    try {
      await client.query(`SELECT pg_advisory_lock(hashtext('gardit_schema_migrations'))`);
      await client.query(`
        CREATE TABLE IF NOT EXISTS gardit_schema_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      const appliedRes = await client.query<{ version: number }>(
        `SELECT version FROM gardit_schema_migrations ORDER BY version ASC`,
      );
      const applied = new Set(appliedRes.rows.map((r) => Number(r.version)));

      let latest = 0;
      for (const migration of POSTGRES_MIGRATIONS) {
        if (applied.has(migration.version)) {
          latest = Math.max(latest, migration.version);
          continue;
        }
        await client.query("BEGIN");
        try {
          await client.query(migration.sql);
          await client.query(
            `INSERT INTO gardit_schema_migrations (version, name) VALUES ($1, $2) ON CONFLICT (version) DO NOTHING`,
            [migration.version, migration.name],
          );
          await client.query("COMMIT");
          latest = Math.max(latest, migration.version);
        } catch (err) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // ignore rollback error
          }
          throw err;
        }
      }
      return latest;
    } catch (err) {
      if (err instanceof StoreUnavailableError || err instanceof GarditError) throw err;
      throw new StoreUnavailableError(
        `PostgresStore.migrate failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    } finally {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtext('gardit_schema_migrations'))`);
      } catch {
        // ignore unlock failure if connection dropped
      }
      client.release();
    }
  }

  private async withTx<T>(fn: (client: PgQueryable) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      if (err instanceof StoreUnavailableError || err instanceof GarditError) throw err;
      throw new StoreUnavailableError(
        `PostgresStore transaction failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    } finally {
      client.release();
    }
  }

  async reserve(req: ReserveRequest): Promise<ReserveOutcome> {
    if (req.leaseTtlMs <= 0) {
      throw new Error("leaseTtlMs must be > 0");
    }
    const nowMs = req.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresIso = new Date(nowMs + req.leaseTtlMs).toISOString();
    const idemExpiresIso = new Date(nowMs + req.idempotencyTtlMs).toISOString();

    const sliceSpecs = req.buckets.map((b) => {
      const { windowStartMs } = getWindowBounds(b.window, nowMs);
      return {
        bucketKey: b.bucketKey,
        window: b.window,
        windowStartIso: new Date(windowStartMs).toISOString(),
        label: `${b.bucketKey}:${b.window}`,
        maxAmountMicro: b.maxAmountMicro,
        maxCount: b.maxCount,
      };
    });

    // Deadlock-free lexicographical lock ordering across buckets, idempotency key, and approvalId
    const lockKeys = Array.from(
      new Set([
        ...sliceSpecs.map((s) => `bkt:${s.bucketKey}:${s.window}:${s.windowStartIso}`),
        ...(req.idempotencyKey ? [`idem:${req.idempotencyKey}`] : []),
        ...(req.approvalId ? [`appr:${req.approvalId}`] : []),
      ]),
    ).sort();

    return this.withTx(async (tx) => {
      for (const lockKey of lockKeys) {
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey]);
      }

      // 0. Check active kill switches FIRST inside the transaction
      const killScopes = req.killSwitchScopes ?? [];
      if (killScopes.length > 0) {
        const killRes = await tx.query<{ scope: string; reason: string | null }>(
          `SELECT scope, reason FROM gardit_kill_switches WHERE active = TRUE AND scope = ANY($1::text[]) LIMIT 1`,
          [killScopes],
        );
        const ks = killRes.rows[0];
        if (ks) {
          return {
            ok: false,
            code: "KILL_SWITCH_ACTIVE",
            killScope: ks.scope,
            killReason: ks.reason ?? undefined,
          };
        }
      }

      // 1. Validate single-use approvalId if supplied
      if (req.approvalId) {
        const apprRes = await tx.query<{
          approval_id: string;
          intent_hash: string;
          agent_id: string | null;
          status: ApprovalStatus;
          reason: string | null;
          expires_at: string;
        }>(
          `SELECT approval_id, intent_hash, agent_id, status, reason, expires_at::TEXT
           FROM gardit_approvals
           WHERE approval_id = $1`,
          [req.approvalId],
        );
        const appr = apprRes.rows[0];
        if (!appr) {
          return { ok: false, code: "APPROVAL_NOT_FOUND", approvalId: req.approvalId };
        }
        const expMs = new Date(appr.expires_at).getTime();
        if (appr.status === "REJECTED") {
          return {
            ok: false,
            code: "APPROVAL_REJECTED",
            approvalId: appr.approval_id,
            approvalReason: appr.reason ?? undefined,
          };
        }
        if (appr.status === "EXPIRED" || expMs <= nowMs) {
          await tx.query(`UPDATE gardit_approvals SET status = 'EXPIRED' WHERE approval_id = $1`, [
            appr.approval_id,
          ]);
          return {
            ok: false,
            code: "APPROVAL_EXPIRED",
            approvalId: appr.approval_id,
            approvalExpiredAtMs: expMs,
          };
        }
        if (appr.status === "CONSUMED") {
          return { ok: false, code: "APPROVAL_ALREADY_CONSUMED", approvalId: appr.approval_id };
        }
        if (appr.status === "PENDING") {
          return { ok: false, code: "APPROVAL_PENDING", approvalId: appr.approval_id };
        }
        if (appr.intent_hash !== req.intentHash) {
          return { ok: false, code: "APPROVAL_INTENT_MISMATCH", approvalId: appr.approval_id };
        }
        if (appr.agent_id && req.requestingAgentId && appr.agent_id !== req.requestingAgentId) {
          return { ok: false, code: "APPROVAL_AGENT_MISMATCH", approvalId: appr.approval_id };
        }
      }

      // 2. Idempotency check
      if (req.idempotencyKey) {
        const idemRes = await tx.query<{
          state: IdempotencyState;
          intent_hash: string;
          reservation_id: string | null;
          receipt: GarditReceipt | null;
        }>(
          `SELECT state, intent_hash, reservation_id, receipt
           FROM gardit_idempotency
           WHERE key = $1 AND expires_at > $2`,
          [req.idempotencyKey, nowIso],
        );
        const existing = idemRes.rows[0];
        if (existing) {
          if (existing.state === "COMMITTED") {
            if (existing.intent_hash !== req.intentHash) {
              return { ok: false, code: "IDEMPOTENCY_CONFLICT", idempotencyState: "COMMITTED" };
            }
            return {
              ok: false,
              code: "ALREADY_COMMITTED",
              originalReceiptId: existing.receipt?.receiptId ?? existing.reservation_id ?? "unknown",
              cachedReceipt: existing.receipt ?? undefined,
            };
          }
          if (existing.state === "IN_FLIGHT") {
            if (existing.intent_hash !== req.intentHash) {
              return { ok: false, code: "IDEMPOTENCY_CONFLICT", idempotencyState: "IN_FLIGHT" };
            }
            return { ok: false, code: "IN_FLIGHT_DUPLICATE", idempotencyState: "IN_FLIGHT" };
          }
          if (existing.state === "AMBIGUOUS") {
            return { ok: false, code: "AMBIGUOUS_LOCKED", idempotencyState: "AMBIGUOUS" };
          }
        }
      }

      // 3. Indexed read-only aggregation over normalized gardit_bucket_entries
      for (const spec of sliceSpecs) {
        const usageRes = await tx.query<{
          spent_micro: string;
          reserved_micro: string;
          cnt: string;
        }>(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'SETTLED' THEN actual_micro ELSE 0 END), 0)::TEXT AS spent_micro,
             COALESCE(SUM(CASE WHEN status IN ('RESERVED', 'AMBIGUOUS') AND expires_at > $4 THEN amount_micro ELSE 0 END), 0)::TEXT AS reserved_micro,
             COALESCE(COUNT(*) FILTER (WHERE status = 'SETTLED' OR (status IN ('RESERVED', 'AMBIGUOUS') AND expires_at > $4)), 0)::TEXT AS cnt
           FROM gardit_bucket_entries
           WHERE bucket_key = $1 AND window_unit = $2 AND window_start = $3`,
          [spec.bucketKey, spec.window, spec.windowStartIso, nowIso],
        );
        const row = usageRes.rows[0];
        const spent = BigInt(row?.spent_micro ?? "0");
        const reserved = BigInt(row?.reserved_micro ?? "0");
        const count = Number(row?.cnt ?? "0");

        if (spec.maxAmountMicro !== undefined) {
          const used = spent + reserved;
          const remaining = spec.maxAmountMicro > used ? spec.maxAmountMicro - used : 0n;
          if (used + req.amountMicro > spec.maxAmountMicro) {
            return {
              ok: false,
              code: "BUDGET_EXCEEDED",
              bucket: spec.label,
              remainingMicro: remaining,
            };
          }
        }
        if (spec.maxCount !== undefined && count + 1 > spec.maxCount) {
          return {
            ok: false,
            code: "VELOCITY_EXCEEDED",
            bucket: spec.label,
          };
        }
      }

      // 4. Consume approvalId + insert reservation + normalized bucket entries + IN_FLIGHT lock
      if (req.approvalId) {
        await tx.query(
          `UPDATE gardit_approvals SET status = 'CONSUMED', consumed_at = $2 WHERE approval_id = $1`,
          [req.approvalId, nowIso],
        );
      }

      const agentId = req.requestingAgentId ?? req.metadata?.agentId ?? null;
      const sanitizedMeta = req.metadata ? JSON.stringify(redactValue(req.metadata)) : null;

      await tx.query(
        `INSERT INTO gardit_reservations
         (id, intent_hash, currency, amount_micro, status, idempotency_key, agent_id, metadata, expires_at, created_at)
         VALUES ($1, $2, $3, $4, 'RESERVED', $5, $6, $7::jsonb, $8, $9)`,
        [
          req.reservationId,
          req.intentHash,
          req.currency,
          req.amountMicro.toString(10),
          req.idempotencyKey ?? null,
          agentId,
          sanitizedMeta,
          leaseExpiresIso,
          nowIso,
        ],
      );

      for (const spec of sliceSpecs) {
        await tx.query(
          `INSERT INTO gardit_bucket_entries
           (bucket_key, window_unit, window_start, reservation_id, amount_micro, actual_micro, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, 0, 'RESERVED', $6)`,
          [
            spec.bucketKey,
            spec.window,
            spec.windowStartIso,
            req.reservationId,
            req.amountMicro.toString(10),
            leaseExpiresIso,
          ],
        );
      }

      if (req.idempotencyKey) {
        await tx.query(
          `INSERT INTO gardit_idempotency (key, intent_hash, state, reservation_id, expires_at, updated_at)
           VALUES ($1, $2, 'IN_FLIGHT', $3, $4, $5)
           ON CONFLICT (key) DO UPDATE SET
             intent_hash = EXCLUDED.intent_hash,
             state = 'IN_FLIGHT',
             reservation_id = EXCLUDED.reservation_id,
             receipt = NULL,
             expires_at = EXCLUDED.expires_at,
             updated_at = EXCLUDED.updated_at`,
          [req.idempotencyKey, req.intentHash, req.reservationId, idemExpiresIso, nowIso],
        );
      }

      return { ok: true, reservationId: req.reservationId };
    });
  }

  async settle(req: SettleRequest): Promise<SettleOutcome> {
    const nowIso = new Date(req.nowMs ?? Date.now()).toISOString();

    return this.withTx(async (tx) => {
      const current = await tx.query<{
        status: string;
        expires_at: string;
        idempotency_key: string | null;
      }>(
        `SELECT status, expires_at::TEXT, idempotency_key
         FROM gardit_reservations
         WHERE id = $1`,
        [req.reservationId],
      );
      const row = current.rows[0];
      if (!row) {
        return { lateSettlement: true };
      }
      if (row.status === "SETTLED") {
        return { lateSettlement: false };
      }

      const lateSettlement =
        row.status === "RELEASED" || new Date(row.expires_at).getTime() <= new Date(nowIso).getTime();

      await tx.query(
        `UPDATE gardit_reservations
         SET status = 'SETTLED', actual_micro = $2
         WHERE id = $1`,
        [req.reservationId, req.actualAmountMicro.toString(10)],
      );

      await tx.query(
        `UPDATE gardit_bucket_entries
         SET status = 'SETTLED', actual_micro = $2
         WHERE reservation_id = $1`,
        [req.reservationId, req.actualAmountMicro.toString(10)],
      );

      const idemKey = row.idempotency_key ?? req.receipt.idempotencyKey;
      if (idemKey) {
        const finalReceipt = lateSettlement ? { ...req.receipt, lateSettlement: true } : req.receipt;
        await tx.query(
          `UPDATE gardit_idempotency
           SET state = 'COMMITTED', receipt = $2::jsonb, updated_at = $3
           WHERE key = $1`,
          [idemKey, JSON.stringify(finalReceipt), nowIso],
        );
      }

      return { lateSettlement };
    });
  }

  async release(req: ReleaseRequest): Promise<void> {
    await this.withTx(async (tx) => {
      const res = await tx.query<{ idempotency_key: string | null }>(
        `UPDATE gardit_reservations
         SET status = 'RELEASED'
         WHERE id = $1 AND status IN ('RESERVED', 'AMBIGUOUS')
         RETURNING idempotency_key`,
        [req.reservationId],
      );
      await tx.query(
        `UPDATE gardit_bucket_entries
         SET status = 'RELEASED'
         WHERE reservation_id = $1 AND status IN ('RESERVED', 'AMBIGUOUS')`,
        [req.reservationId],
      );
      const idemKey = res.rows[0]?.idempotency_key;
      if (idemKey) {
        await tx.query(
          `UPDATE gardit_idempotency
           SET state = 'RELEASED', updated_at = NOW()
           WHERE key = $1 AND reservation_id = $2`,
          [idemKey, req.reservationId],
        );
      }
    });
  }

  async markAmbiguous(req: MarkAmbiguousRequest): Promise<void> {
    await this.withTx(async (tx) => {
      const res = await tx.query<{ idempotency_key: string | null }>(
        `UPDATE gardit_reservations
         SET status = 'AMBIGUOUS'
         WHERE id = $1 AND status = 'RESERVED'
         RETURNING idempotency_key`,
        [req.reservationId],
      );
      await tx.query(
        `UPDATE gardit_bucket_entries
         SET status = 'AMBIGUOUS'
         WHERE reservation_id = $1 AND status = 'RESERVED'`,
        [req.reservationId],
      );
      const idemKey = res.rows[0]?.idempotency_key ?? req.receipt.idempotencyKey;
      if (idemKey) {
        await tx.query(
          `UPDATE gardit_idempotency
           SET state = 'AMBIGUOUS', receipt = $2::jsonb, updated_at = NOW()
           WHERE key = $1`,
          [idemKey, JSON.stringify(req.receipt)],
        );
      }
    });
  }

  async getReservation(reservationId: string, nowMs = Date.now()): Promise<ReservationRecord | undefined> {
    try {
      const res = await this.pool.query<{
        id: string;
        intent_hash: string;
        currency: string;
        amount_micro: string;
        actual_micro: string;
        status: string;
        idempotency_key: string | null;
        agent_id: string | null;
        metadata: ReservationMetadata | null;
        expires_at: string;
      }>(
        `SELECT id, intent_hash, currency, amount_micro::TEXT, actual_micro::TEXT, status,
                idempotency_key, agent_id, metadata, expires_at::TEXT
         FROM gardit_reservations
         WHERE id = $1`,
        [reservationId],
      );
      const row = res.rows[0];
      if (!row) return undefined;
      const expiresAtMs = new Date(row.expires_at).getTime();
      let status = row.status as ReservationRecord["status"];
      if (status === "RESERVED" && expiresAtMs <= nowMs) {
        status = "RELEASED";
      }
      return {
        reservationId: row.id,
        status,
        amountMicro: BigInt(row.amount_micro),
        actualMicro: BigInt(row.actual_micro ?? "0"),
        currency: row.currency,
        intentHash: row.intent_hash,
        idempotencyKey: row.idempotency_key ?? undefined,
        agentId: row.agent_id ?? row.metadata?.agentId ?? undefined,
        expiresAtMs,
        metadata: row.metadata ?? undefined,
      };
    } catch (err) {
      throw new StoreUnavailableError(
        `PostgresStore.getReservation failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  }

  async healthCheck(): Promise<StoreHealthStatus> {
    try {
      await this.pool.query(`SELECT 1`);
      let schemaVersion: number | undefined;
      try {
        const res = await this.pool.query<{ v: string | number | null }>(
          `SELECT COALESCE(MAX(version), 0) AS v FROM gardit_schema_migrations`,
        );
        schemaVersion = Number(res.rows[0]?.v ?? 0);
      } catch {
        schemaVersion = 0;
      }
      return { ok: true, store: "postgres", schemaVersion };
    } catch (err) {
      return {
        ok: false,
        store: "postgres",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async reconcile(req: ReconcileRequest): Promise<void> {
    await this.withTx(async (tx) => {
      const idemRes = await tx.query<{ reservation_id: string | null }>(
        `SELECT reservation_id FROM gardit_idempotency WHERE key = $1`,
        [req.idempotencyKey],
      );
      const resId = idemRes.rows[0]?.reservation_id;
      if (req.resolution === "RELEASED") {
        if (resId) {
          await tx.query(
            `UPDATE gardit_reservations SET status = 'RELEASED' WHERE id = $1 AND status IN ('RESERVED', 'AMBIGUOUS')`,
            [resId],
          );
          await tx.query(
            `UPDATE gardit_bucket_entries SET status = 'RELEASED' WHERE reservation_id = $1 AND status IN ('RESERVED', 'AMBIGUOUS')`,
            [resId],
          );
        }
        await tx.query(`UPDATE gardit_idempotency SET state = 'RELEASED', updated_at = NOW() WHERE key = $1`, [
          req.idempotencyKey,
        ]);
      } else if (req.resolution === "COMMITTED") {
        if (resId && req.receipt) {
          const actual = (req.actualAmountMicro ?? BigInt(req.receipt.reservedMicro)).toString(10);
          await tx.query(
            `UPDATE gardit_reservations SET status = 'SETTLED', actual_micro = $2 WHERE id = $1`,
            [resId, actual],
          );
          await tx.query(
            `UPDATE gardit_bucket_entries SET status = 'SETTLED', actual_micro = $2 WHERE reservation_id = $1`,
            [resId, actual],
          );
        }
        await tx.query(
          `UPDATE gardit_idempotency SET state = 'COMMITTED', receipt = COALESCE($2::jsonb, receipt), updated_at = NOW() WHERE key = $1`,
          [req.idempotencyKey, req.receipt ? JSON.stringify(req.receipt) : null],
        );
      }
    });
  }

  async getUsage(bucketKey: string, window: WindowUnit = "day", nowMs = Date.now()): Promise<BucketUsage> {
    const { windowStartMs } = getWindowBounds(window, nowMs);
    const windowStartIso = new Date(windowStartMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();

    const res = await this.pool.query<{ spent_micro: string; reserved_micro: string; cnt: string }>(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'SETTLED' THEN actual_micro ELSE 0 END), 0)::TEXT AS spent_micro,
         COALESCE(SUM(CASE WHEN status IN ('RESERVED', 'AMBIGUOUS') AND expires_at > $4 THEN amount_micro ELSE 0 END), 0)::TEXT AS reserved_micro,
         COALESCE(COUNT(*) FILTER (WHERE status = 'SETTLED' OR (status IN ('RESERVED', 'AMBIGUOUS') AND expires_at > $4)), 0)::TEXT AS cnt
       FROM gardit_bucket_entries
       WHERE bucket_key = $1 AND window_unit = $2 AND window_start = $3`,
      [bucketKey, window, windowStartIso, nowIso],
    );
    const row = res.rows[0];
    return {
      spentMicro: BigInt(row?.spent_micro ?? "0"),
      reservedMicro: BigInt(row?.reserved_micro ?? "0"),
      count: Number(row?.cnt ?? "0"),
    };
  }

  async checkIdempotency(
    idempotencyKey: string,
    intentHash: string,
    nowMs = Date.now(),
  ): Promise<ReserveOutcome | null> {
    const res = await this.pool.query<{
      state: IdempotencyState;
      intent_hash: string;
      reservation_id: string | null;
      receipt: GarditReceipt | null;
    }>(
      `SELECT state, intent_hash, reservation_id, receipt
       FROM gardit_idempotency
       WHERE key = $1 AND expires_at > $2`,
      [idempotencyKey, new Date(nowMs).toISOString()],
    );
    const existing = res.rows[0];
    if (!existing) return null;
    if (existing.state === "COMMITTED") {
      if (existing.intent_hash !== intentHash) {
        return { ok: false, code: "IDEMPOTENCY_CONFLICT", idempotencyState: "COMMITTED" };
      }
      return {
        ok: false,
        code: "ALREADY_COMMITTED",
        originalReceiptId: existing.receipt?.receiptId ?? existing.reservation_id ?? "unknown",
        cachedReceipt: existing.receipt ?? undefined,
      };
    }
    if (existing.state === "IN_FLIGHT") {
      if (existing.intent_hash !== intentHash) {
        return { ok: false, code: "IDEMPOTENCY_CONFLICT", idempotencyState: "IN_FLIGHT" };
      }
      return { ok: false, code: "IN_FLIGHT_DUPLICATE", idempotencyState: "IN_FLIGHT" };
    }
    if (existing.state === "AMBIGUOUS") {
      return { ok: false, code: "AMBIGUOUS_LOCKED", idempotencyState: "AMBIGUOUS" };
    }
    return null;
  }

  async setKillSwitch(
    scope: string,
    active: boolean,
    opts?: { reason?: string; updatedBy?: string; nowMs?: number },
  ): Promise<KillSwitchRecord> {
    const nowMs = opts?.nowMs ?? Date.now();
    await this.pool.query(
      `INSERT INTO gardit_kill_switches (scope, active, reason, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (scope) DO UPDATE SET
         active = EXCLUDED.active,
         reason = EXCLUDED.reason,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [scope, active, opts?.reason ?? null, opts?.updatedBy ?? null, new Date(nowMs).toISOString()],
    );
    return {
      scope,
      active,
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.updatedBy ? { updatedBy: opts.updatedBy } : {}),
      updatedAtMs: nowMs,
    };
  }

  async listKillSwitches(): Promise<readonly KillSwitchRecord[]> {
    const res = await this.pool.query<{
      scope: string;
      active: boolean;
      reason: string | null;
      updated_by: string | null;
      updated_at: string;
    }>(`SELECT scope, active, reason, updated_by, updated_at::TEXT FROM gardit_kill_switches WHERE active = TRUE`);
    return res.rows.map((r) => ({
      scope: r.scope,
      active: r.active,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.updated_by ? { updatedBy: r.updated_by } : {}),
      updatedAtMs: new Date(r.updated_at).getTime(),
    }));
  }

  async createApproval(req: CreateApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    const expMs = nowMs + req.ttlMs;
    const redactedFacts = req.facts ? (redactValue(req.facts) as Record<string, unknown>) : undefined;
    await this.pool.query(
      `INSERT INTO gardit_approvals
       (approval_id, intent_hash, agent_id, action, rail, amount_micro, currency, recipient, status, facts, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9::jsonb, $10, $11)`,
      [
        req.approvalId,
        req.intentHash,
        req.agentId ?? null,
        req.action,
        req.rail,
        req.amountMicro.toString(10),
        req.currency,
        req.recipient ?? null,
        redactedFacts ? JSON.stringify(redactedFacts) : null,
        new Date(nowMs).toISOString(),
        new Date(expMs).toISOString(),
      ],
    );
    return {
      approvalId: req.approvalId,
      intentHash: req.intentHash,
      ...(req.agentId ? { agentId: req.agentId } : {}),
      action: req.action,
      rail: req.rail,
      amountMicro: req.amountMicro.toString(10),
      currency: req.currency,
      ...(req.recipient ? { recipient: req.recipient } : {}),
      status: "PENDING",
      createdAtMs: nowMs,
      expiresAtMs: expMs,
      ...(redactedFacts ? { facts: redactedFacts } : {}),
    };
  }

  async getApproval(approvalId: string, nowMs = Date.now()): Promise<ApprovalRecord | undefined> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT *, created_at::TEXT AS created_at_txt, expires_at::TEXT AS expires_at_txt, decided_at::TEXT AS decided_at_txt, consumed_at::TEXT AS consumed_at_txt
       FROM gardit_approvals WHERE approval_id = $1`,
      [approvalId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return this.mapApprovalRow(row, nowMs);
  }

  async decideApproval(req: DecideApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    return this.withTx(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`appr:${req.approvalId}`]);
      const res = await tx.query<Record<string, unknown>>(
        `SELECT *, created_at::TEXT AS created_at_txt, expires_at::TEXT AS expires_at_txt, decided_at::TEXT AS decided_at_txt, consumed_at::TEXT AS consumed_at_txt
         FROM gardit_approvals WHERE approval_id = $1`,
        [req.approvalId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new GarditError("APPROVAL_NOT_FOUND", `Approval "${req.approvalId}" does not exist.`);
      }
      const mapped = this.mapApprovalRow(row, nowMs);
      if (mapped.status === "EXPIRED") {
        await tx.query(`UPDATE gardit_approvals SET status = 'EXPIRED' WHERE approval_id = $1`, [req.approvalId]);
        throw new GarditError("APPROVAL_EXPIRED", `Approval "${req.approvalId}" has already expired.`);
      }
      if (mapped.status !== "PENDING") {
        throw new GarditError(
          "INTERNAL_GUARD_ERROR",
          `Approval "${req.approvalId}" cannot transition from ${mapped.status} to ${req.decision}.`,
        );
      }
      await tx.query(
        `UPDATE gardit_approvals
         SET status = $2, decided_by = $3, reason = $4, decided_at = $5
         WHERE approval_id = $1`,
        [req.approvalId, req.decision, req.decidedBy ?? null, req.reason ?? null, new Date(nowMs).toISOString()],
      );
      return {
        ...mapped,
        status: req.decision,
        decidedAtMs: nowMs,
        ...(req.decidedBy ? { decidedBy: req.decidedBy } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
      };
    });
  }

  async listApprovals(status?: ApprovalStatus, nowMs = Date.now()): Promise<readonly ApprovalRecord[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT *, created_at::TEXT AS created_at_txt, expires_at::TEXT AS expires_at_txt, decided_at::TEXT AS decided_at_txt, consumed_at::TEXT AS consumed_at_txt
       FROM gardit_approvals ORDER BY created_at DESC LIMIT 200`,
    );
    const mapped = res.rows.map((r) => this.mapApprovalRow(r, nowMs));
    return status ? mapped.filter((a) => a.status === status) : mapped;
  }

  private mapApprovalRow(row: Record<string, unknown>, nowMs: number): ApprovalRecord {
    const expMs = new Date(String(row.expires_at_txt ?? row.expires_at)).getTime();
    let status = String(row.status) as ApprovalStatus;
    if ((status === "PENDING" || status === "APPROVED") && expMs <= nowMs) {
      status = "EXPIRED";
    }
    return {
      approvalId: String(row.approval_id),
      intentHash: String(row.intent_hash),
      ...(row.agent_id ? { agentId: String(row.agent_id) } : {}),
      action: String(row.action),
      rail: String(row.rail),
      amountMicro: String(row.amount_micro),
      currency: String(row.currency),
      ...(row.recipient ? { recipient: String(row.recipient) } : {}),
      status,
      ...(row.reason ? { reason: String(row.reason) } : {}),
      ...(row.decided_by ? { decidedBy: String(row.decided_by) } : {}),
      createdAtMs: new Date(String(row.created_at_txt ?? row.created_at)).getTime(),
      expiresAtMs: expMs,
      ...(row.decided_at_txt ? { decidedAtMs: new Date(String(row.decided_at_txt)).getTime() } : {}),
      ...(row.consumed_at_txt ? { consumedAtMs: new Date(String(row.consumed_at_txt)).getTime() } : {}),
      ...(row.facts ? { facts: row.facts as Record<string, unknown> } : {}),
    };
  }
}
