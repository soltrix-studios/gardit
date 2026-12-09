import { GarditError } from "../errors.js";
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

interface StoredReservation {
  readonly reservationId: string;
  readonly amountMicro: bigint;
  actualMicro: bigint;
  readonly currency: string;
  readonly intentHash: string;
  readonly idempotencyKey?: string;
  readonly agentId?: string;
  readonly metadata?: ReservationMetadata;
  status: "RESERVED" | "SETTLED" | "RELEASED" | "AMBIGUOUS";
  readonly expiresAtMs: number;
  readonly windowSlices: Array<{
    readonly sliceKey: string;
    readonly bucketKey: string;
    readonly window: WindowUnit;
  }>;
}

interface StoredIdempotency {
  state: IdempotencyState;
  readonly intentHash: string;
  reservationId?: string;
  receipt?: GarditReceipt;
  expiresAtMs: number;
}

interface BucketLedger {
  spentMicro: bigint;
  reservedMicro: bigint;
  count: number;
}

/**
 * Single-node, zero-dependency, synchronous atomic MemoryStore.
 * Intended for unit tests, simulations, and single-instance processes.
 * Use RedisStore or PostgresStore for multi-replica production deployments.
 */
export class MemoryStore implements StoreAdapter {
  private readonly reservations = new Map<string, StoredReservation>();
  private readonly idempotency = new Map<string, StoredIdempotency>();
  private readonly buckets = new Map<string, BucketLedger>();
  private readonly killSwitches = new Map<string, KillSwitchRecord>();
  private readonly approvals = new Map<string, ApprovalRecord>();

  private sliceKey(bucketKey: string, window: WindowUnit, windowStartMs: number): string {
    return `${bucketKey}:${window}:${windowStartMs}`;
  }

  private getOrCreateBucket(sliceKey: string): BucketLedger {
    let b = this.buckets.get(sliceKey);
    if (!b) {
      b = { spentMicro: 0n, reservedMicro: 0n, count: 0 };
      this.buckets.set(sliceKey, b);
    }
    return b;
  }

  /** Reap expired reservations (freeing budget + velocity count) and expired idempotency entries. */
  private sweep(nowMs: number): void {
    for (const [, res] of this.reservations) {
      if ((res.status === "RESERVED" || res.status === "AMBIGUOUS") && res.expiresAtMs <= nowMs) {
        for (const s of res.windowSlices) {
          const ledger = this.buckets.get(s.sliceKey);
          if (ledger) {
            ledger.reservedMicro =
              ledger.reservedMicro >= res.amountMicro ? ledger.reservedMicro - res.amountMicro : 0n;
            ledger.count = Math.max(0, ledger.count - 1);
          }
        }
        res.status = "RELEASED";
      }
    }

    for (const [key, entry] of this.idempotency) {
      if (entry.expiresAtMs <= nowMs) {
        this.idempotency.delete(key);
      }
    }

    for (const [id, appr] of this.approvals) {
      if ((appr.status === "PENDING" || appr.status === "APPROVED") && appr.expiresAtMs <= nowMs) {
        this.approvals.set(id, { ...appr, status: "EXPIRED" });
      }
    }
  }

  async reserve(req: ReserveRequest): Promise<ReserveOutcome> {
    if (req.leaseTtlMs <= 0) {
      throw new Error("leaseTtlMs must be > 0");
    }
    const nowMs = req.nowMs ?? Date.now();
    this.sweep(nowMs);

    // 0. Enforce active kill switches FIRST (even before pending approval resumes or budget checks)
    for (const scope of req.killSwitchScopes ?? []) {
      const ks = this.killSwitches.get(scope);
      if (ks?.active) {
        return {
          ok: false,
          code: "KILL_SWITCH_ACTIVE",
          killScope: ks.scope,
          killReason: ks.reason,
        };
      }
    }

    // 1. Validate approvalId if present (read-only until Phase 2 commit)
    let matchedApproval: ApprovalRecord | undefined;
    if (req.approvalId) {
      const appr = this.approvals.get(req.approvalId);
      if (!appr) {
        return { ok: false, code: "APPROVAL_NOT_FOUND", approvalId: req.approvalId };
      }
      if (appr.status === "REJECTED") {
        return {
          ok: false,
          code: "APPROVAL_REJECTED",
          approvalId: appr.approvalId,
          approvalReason: appr.reason,
        };
      }
      if (appr.status === "EXPIRED" || appr.expiresAtMs <= nowMs) {
        this.approvals.set(appr.approvalId, { ...appr, status: "EXPIRED" });
        return {
          ok: false,
          code: "APPROVAL_EXPIRED",
          approvalId: appr.approvalId,
          approvalExpiredAtMs: appr.expiresAtMs,
        };
      }
      if (appr.status === "CONSUMED") {
        return { ok: false, code: "APPROVAL_ALREADY_CONSUMED", approvalId: appr.approvalId };
      }
      if (appr.status === "PENDING") {
        return { ok: false, code: "APPROVAL_PENDING", approvalId: appr.approvalId };
      }
      if (appr.intentHash !== req.intentHash) {
        return { ok: false, code: "APPROVAL_INTENT_MISMATCH", approvalId: appr.approvalId };
      }
      if (appr.agentId && req.requestingAgentId && appr.agentId !== req.requestingAgentId) {
        return { ok: false, code: "APPROVAL_AGENT_MISMATCH", approvalId: appr.approvalId };
      }
      matchedApproval = appr;
    }

    // 2. Check idempotency state (4-state machine)
    if (req.idempotencyKey) {
      const existing = this.idempotency.get(req.idempotencyKey);
      if (existing) {
        if (existing.state === "COMMITTED") {
          if (existing.intentHash !== req.intentHash) {
            return {
              ok: false,
              code: "IDEMPOTENCY_CONFLICT",
              idempotencyState: "COMMITTED",
            };
          }
          return {
            ok: false,
            code: "ALREADY_COMMITTED",
            originalReceiptId: existing.receipt?.receiptId ?? existing.reservationId ?? "unknown",
            cachedReceipt: existing.receipt,
          };
        }
        if (existing.state === "IN_FLIGHT") {
          if (existing.intentHash !== req.intentHash) {
            return {
              ok: false,
              code: "IDEMPOTENCY_CONFLICT",
              idempotencyState: "IN_FLIGHT",
            };
          }
          return {
            ok: false,
            code: "IN_FLIGHT_DUPLICATE",
            idempotencyState: "IN_FLIGHT",
          };
        }
        if (existing.state === "AMBIGUOUS") {
          return {
            ok: false,
            code: "AMBIGUOUS_LOCKED",
            idempotencyState: "AMBIGUOUS",
          };
        }
      }
    }

    // 3. Phase 1: Pure read-only validation across ALL buckets (never burn tokens on reject!)
    const resolvedSlices: Array<{
      sliceKey: string;
      bucketKey: string;
      window: WindowUnit;
    }> = [];

    for (const constraint of req.buckets) {
      const { windowStartMs } = getWindowBounds(constraint.window, nowMs);
      const sKey = this.sliceKey(constraint.bucketKey, constraint.window, windowStartMs);
      const ledger = this.buckets.get(sKey) ?? { spentMicro: 0n, reservedMicro: 0n, count: 0 };

      if (constraint.maxAmountMicro !== undefined) {
        const used = ledger.spentMicro + ledger.reservedMicro;
        const remaining =
          constraint.maxAmountMicro > used ? constraint.maxAmountMicro - used : 0n;
        if (used + req.amountMicro > constraint.maxAmountMicro) {
          return {
            ok: false,
            code: "BUDGET_EXCEEDED",
            bucket: `${constraint.bucketKey}:${constraint.window}`,
            remainingMicro: remaining,
          };
        }
      }

      if (constraint.maxCount !== undefined) {
        if (ledger.count + 1 > constraint.maxCount) {
          return {
            ok: false,
            code: "VELOCITY_EXCEEDED",
            bucket: `${constraint.bucketKey}:${constraint.window}`,
          };
        }
      }

      resolvedSlices.push({
        sliceKey: sKey,
        bucketKey: constraint.bucketKey,
        window: constraint.window,
      });
    }

    // 4. Phase 2: Atomic commit of reservation + single-use approval consumption + IN_FLIGHT lock
    if (matchedApproval) {
      this.approvals.set(matchedApproval.approvalId, {
        ...matchedApproval,
        status: "CONSUMED",
        consumedAtMs: nowMs,
      });
    }

    for (const slice of resolvedSlices) {
      const ledger = this.getOrCreateBucket(slice.sliceKey);
      ledger.reservedMicro += req.amountMicro;
      ledger.count += 1;
    }

    const agentId = req.requestingAgentId ?? req.metadata?.agentId;
    this.reservations.set(req.reservationId, {
      reservationId: req.reservationId,
      amountMicro: req.amountMicro,
      actualMicro: 0n,
      currency: req.currency,
      intentHash: req.intentHash,
      idempotencyKey: req.idempotencyKey,
      ...(agentId ? { agentId } : {}),
      ...(req.metadata ? { metadata: redactValue(req.metadata) as ReservationMetadata } : {}),
      status: "RESERVED",
      expiresAtMs: nowMs + req.leaseTtlMs,
      windowSlices: resolvedSlices,
    });

    if (req.idempotencyKey) {
      this.idempotency.set(req.idempotencyKey, {
        state: "IN_FLIGHT",
        intentHash: req.intentHash,
        reservationId: req.reservationId,
        expiresAtMs: nowMs + req.idempotencyTtlMs,
      });
    }

    return { ok: true, reservationId: req.reservationId };
  }

  async settle(req: SettleRequest): Promise<SettleOutcome> {
    const nowMs = req.nowMs ?? Date.now();
    this.sweep(nowMs);
    const res = this.reservations.get(req.reservationId);

    if (!res) {
      if (req.buckets) {
        for (const b of req.buckets) {
          const { windowStartMs } = getWindowBounds(b.window, nowMs);
          const sKey = this.sliceKey(b.bucketKey, b.window, windowStartMs);
          const ledger = this.getOrCreateBucket(sKey);
          ledger.spentMicro += req.actualAmountMicro;
          ledger.count += 1;
        }
      }
      if (req.receipt.idempotencyKey) {
        this.idempotency.set(req.receipt.idempotencyKey, {
          state: "COMMITTED",
          intentHash: req.receipt.intentHash,
          reservationId: req.reservationId,
          receipt: { ...req.receipt, lateSettlement: true },
          expiresAtMs: nowMs + 86_400_000,
        });
      }
      return { lateSettlement: true };
    }

    if (res.status === "SETTLED") {
      return { lateSettlement: false };
    }

    const lateSettlement = res.status === "RELEASED";

    for (const s of res.windowSlices) {
      const ledger = this.getOrCreateBucket(s.sliceKey);
      if (res.status === "RESERVED" || res.status === "AMBIGUOUS") {
        ledger.reservedMicro =
          ledger.reservedMicro >= res.amountMicro ? ledger.reservedMicro - res.amountMicro : 0n;
      } else if (lateSettlement) {
        ledger.count += 1;
      }
      ledger.spentMicro += req.actualAmountMicro;
    }

    res.actualMicro = req.actualAmountMicro;
    res.status = "SETTLED";

    if (res.idempotencyKey) {
      const idem = this.idempotency.get(res.idempotencyKey);
      const finalReceipt = lateSettlement ? { ...req.receipt, lateSettlement: true } : req.receipt;
      if (idem) {
        idem.state = "COMMITTED";
        idem.receipt = finalReceipt;
      }
    }

    return { lateSettlement };
  }

  async release(req: ReleaseRequest): Promise<void> {
    const res = this.reservations.get(req.reservationId);
    if (!res) return;
    if (res.status === "RELEASED" || res.status === "SETTLED") return;

    for (const s of res.windowSlices) {
      const ledger = this.buckets.get(s.sliceKey);
      if (ledger) {
        ledger.reservedMicro =
          ledger.reservedMicro >= res.amountMicro ? ledger.reservedMicro - res.amountMicro : 0n;
        ledger.count = Math.max(0, ledger.count - 1);
      }
    }

    res.status = "RELEASED";
    if (res.idempotencyKey) {
      const idem = this.idempotency.get(res.idempotencyKey);
      if (idem && idem.reservationId === res.reservationId) {
        idem.state = "RELEASED";
      }
    }
  }

  async markAmbiguous(req: MarkAmbiguousRequest): Promise<void> {
    const res = this.reservations.get(req.reservationId);
    if (res && res.status === "RESERVED") {
      res.status = "AMBIGUOUS";
    }
    if (res?.idempotencyKey) {
      const idem = this.idempotency.get(res.idempotencyKey);
      if (idem) {
        idem.state = "AMBIGUOUS";
        idem.receipt = req.receipt;
      }
    }
  }

  async reconcile(req: ReconcileRequest): Promise<void> {
    const idem = this.idempotency.get(req.idempotencyKey);
    if (!idem) return;
    const res = idem.reservationId ? this.reservations.get(idem.reservationId) : undefined;

    if (req.resolution === "RELEASED") {
      if (res) {
        await this.release({ reservationId: res.reservationId, reason: "manual_reconcile", nowMs: req.nowMs });
      } else {
        idem.state = "RELEASED";
      }
      return;
    }

    if (req.resolution === "COMMITTED") {
      if (res && req.receipt) {
        await this.settle({
          reservationId: res.reservationId,
          actualAmountMicro: req.actualAmountMicro ?? res.amountMicro,
          receipt: req.receipt,
          nowMs: req.nowMs,
        });
      } else {
        idem.state = "COMMITTED";
        if (req.receipt) idem.receipt = req.receipt;
      }
    }
  }

  async getReservation(reservationId: string, nowMs = Date.now()): Promise<ReservationRecord | undefined> {
    this.sweep(nowMs);
    const res = this.reservations.get(reservationId);
    if (!res) return undefined;
    return {
      reservationId: res.reservationId,
      status: res.status,
      amountMicro: res.amountMicro,
      actualMicro: res.actualMicro,
      currency: res.currency,
      intentHash: res.intentHash,
      idempotencyKey: res.idempotencyKey,
      agentId: res.agentId,
      expiresAtMs: res.expiresAtMs,
      metadata: res.metadata,
    };
  }

  async healthCheck(): Promise<StoreHealthStatus> {
    return { ok: true, store: "memory" };
  }

  async getUsage(bucketKey: string, window: WindowUnit = "day", nowMs = Date.now()): Promise<BucketUsage> {
    this.sweep(nowMs);
    const { windowStartMs } = getWindowBounds(window, nowMs);
    const sKey = this.sliceKey(bucketKey, window, windowStartMs);
    const ledger = this.buckets.get(sKey);
    return {
      spentMicro: ledger?.spentMicro ?? 0n,
      reservedMicro: ledger?.reservedMicro ?? 0n,
      count: ledger?.count ?? 0,
    };
  }

  async checkIdempotency(
    idempotencyKey: string,
    intentHash: string,
    nowMs = Date.now(),
  ): Promise<ReserveOutcome | null> {
    this.sweep(nowMs);
    const existing = this.idempotency.get(idempotencyKey);
    if (!existing) return null;
    if (existing.state === "COMMITTED") {
      if (existing.intentHash !== intentHash) {
        return { ok: false, code: "IDEMPOTENCY_CONFLICT", idempotencyState: "COMMITTED" };
      }
      return {
        ok: false,
        code: "ALREADY_COMMITTED",
        originalReceiptId: existing.receipt?.receiptId ?? existing.reservationId ?? "unknown",
        cachedReceipt: existing.receipt,
      };
    }
    if (existing.state === "IN_FLIGHT") {
      if (existing.intentHash !== intentHash) {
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
    const record: KillSwitchRecord = {
      scope,
      active,
      ...(opts?.reason ? { reason: opts.reason } : {}),
      ...(opts?.updatedBy ? { updatedBy: opts.updatedBy } : {}),
      updatedAtMs: opts?.nowMs ?? Date.now(),
    };
    if (active) {
      this.killSwitches.set(scope, record);
    } else {
      this.killSwitches.delete(scope);
    }
    return record;
  }

  async listKillSwitches(): Promise<readonly KillSwitchRecord[]> {
    return Array.from(this.killSwitches.values());
  }

  async createApproval(req: CreateApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    const record: ApprovalRecord = {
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
      expiresAtMs: nowMs + req.ttlMs,
      ...(req.facts ? { facts: redactValue(req.facts) as Record<string, unknown> } : {}),
    };
    this.approvals.set(record.approvalId, record);
    return record;
  }

  async getApproval(approvalId: string, nowMs = Date.now()): Promise<ApprovalRecord | undefined> {
    this.sweep(nowMs);
    return this.approvals.get(approvalId);
  }

  async decideApproval(req: DecideApprovalRequest): Promise<ApprovalRecord> {
    const nowMs = req.nowMs ?? Date.now();
    this.sweep(nowMs);
    const existing = this.approvals.get(req.approvalId);
    if (!existing) {
      throw new GarditError(
        "APPROVAL_NOT_FOUND",
        `Approval "${req.approvalId}" does not exist.`,
        { hint: "Verify the approvalId from the Approval Queue or the 202 response." },
      );
    }
    if (existing.status === "EXPIRED") {
      throw new GarditError("APPROVAL_EXPIRED", `Approval "${req.approvalId}" has already expired.`, {
        hint: "Have the agent submit a fresh request to generate a new approval.",
      });
    }
    if (existing.status !== "PENDING") {
      throw new GarditError(
        "INTERNAL_GUARD_ERROR",
        `Approval "${req.approvalId}" cannot transition from ${existing.status} to ${req.decision}.`,
        { hint: `Approval is already in terminal/decided state "${existing.status}".` },
      );
    }
    const updated: ApprovalRecord = {
      ...existing,
      status: req.decision,
      decidedAtMs: nowMs,
      ...(req.decidedBy ? { decidedBy: req.decidedBy } : {}),
      ...(req.reason ? { reason: req.reason } : {}),
    };
    this.approvals.set(req.approvalId, updated);
    return updated;
  }

  async listApprovals(status?: ApprovalStatus, nowMs = Date.now()): Promise<readonly ApprovalRecord[]> {
    this.sweep(nowMs);
    const all = Array.from(this.approvals.values());
    return status ? all.filter((a) => a.status === status) : all;
  }
}
