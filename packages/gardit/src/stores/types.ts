import type { GarditReceipt } from "../receipts.js";

export type IdempotencyState = "IN_FLIGHT" | "COMMITTED" | "RELEASED" | "AMBIGUOUS";
export type ApprovalStatus = "PENDING" | "APPROVED" | "CONSUMED" | "REJECTED" | "EXPIRED";

export type DimensionKey = "user" | "agent" | "tool" | "merchant" | "rail" | "global";
export type WindowUnit = "minute" | "hour" | "day" | "month";

export interface BucketConstraint {
  readonly bucketKey: string;
  readonly window: WindowUnit;
  readonly maxAmountMicro?: bigint;
  readonly maxCount?: number;
}

export interface KillSwitchRecord {
  readonly scope: string;
  readonly active: boolean;
  readonly reason?: string;
  readonly updatedBy?: string;
  readonly updatedAtMs: number;
}

export interface ApprovalRecord {
  readonly approvalId: string;
  readonly intentHash: string;
  readonly agentId?: string;
  readonly action: string;
  readonly rail: string;
  readonly amountMicro: string;
  readonly currency: string;
  readonly recipient?: string;
  readonly status: ApprovalStatus;
  readonly reason?: string;
  readonly decidedBy?: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly decidedAtMs?: number;
  readonly consumedAtMs?: number;
  readonly facts?: Record<string, unknown>;
}

export interface CreateApprovalRequest {
  readonly approvalId: string;
  readonly intentHash: string;
  readonly agentId?: string;
  readonly action: string;
  readonly rail: string;
  readonly amountMicro: bigint;
  readonly currency: string;
  readonly recipient?: string;
  readonly ttlMs: number;
  readonly facts?: Record<string, unknown>;
  readonly nowMs?: number;
}

export interface DecideApprovalRequest {
  readonly approvalId: string;
  readonly decision: "APPROVED" | "REJECTED";
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface ReservationMetadata {
  readonly action: string;
  readonly rail: string;
  readonly agentId?: string;
  readonly recipient?: string;
  readonly dimensions: Record<string, string>;
  readonly facts?: Record<string, unknown>;
}

export interface ReservationRecord {
  readonly reservationId: string;
  readonly status: "RESERVED" | "SETTLED" | "RELEASED" | "AMBIGUOUS";
  readonly amountMicro: bigint;
  readonly actualMicro: bigint;
  readonly currency: string;
  readonly intentHash: string;
  readonly idempotencyKey?: string;
  readonly agentId?: string;
  readonly expiresAtMs: number;
  readonly metadata?: ReservationMetadata;
}

export interface StoreHealthStatus {
  readonly ok: boolean;
  readonly store: string;
  readonly schemaVersion?: number;
  readonly detail?: string;
}

export interface ReserveRequest {
  readonly reservationId: string;
  readonly amountMicro: bigint;
  readonly currency: string;
  readonly intentHash: string;
  readonly idempotencyKey?: string;
  readonly idempotencyTtlMs: number;
  readonly leaseTtlMs: number;
  readonly buckets: readonly BucketConstraint[];
  readonly killSwitchScopes?: readonly string[];
  readonly approvalId?: string;
  readonly requestingAgentId?: string;
  readonly metadata?: ReservationMetadata;
  readonly nowMs?: number;
}

export type ReserveOutcome =
  | { readonly ok: true; readonly reservationId: string }
  | {
      readonly ok: false;
      readonly code:
        | "KILL_SWITCH_ACTIVE"
        | "APPROVAL_NOT_FOUND"
        | "APPROVAL_PENDING"
        | "APPROVAL_REJECTED"
        | "APPROVAL_EXPIRED"
        | "APPROVAL_ALREADY_CONSUMED"
        | "APPROVAL_INTENT_MISMATCH"
        | "APPROVAL_AGENT_MISMATCH"
        | "BUDGET_EXCEEDED"
        | "VELOCITY_EXCEEDED"
        | "IN_FLIGHT_DUPLICATE"
        | "IDEMPOTENCY_CONFLICT"
        | "AMBIGUOUS_LOCKED";
      readonly bucket?: string;
      readonly remainingMicro?: bigint;
      readonly idempotencyState?: IdempotencyState;
      readonly killScope?: string;
      readonly killReason?: string;
      readonly approvalId?: string;
      readonly approvalReason?: string;
      readonly approvalExpiredAtMs?: number;
    }
  | {
      readonly ok: false;
      readonly code: "ALREADY_COMMITTED";
      readonly originalReceiptId: string;
      readonly cachedReceipt?: GarditReceipt;
    };

export interface SettleRequest {
  readonly reservationId: string;
  readonly actualAmountMicro: bigint;
  readonly receipt: GarditReceipt;
  readonly buckets?: readonly BucketConstraint[];
  readonly nowMs?: number;
}

export interface SettleOutcome {
  readonly lateSettlement: boolean;
}

export interface ReleaseRequest {
  readonly reservationId: string;
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface MarkAmbiguousRequest {
  readonly reservationId: string;
  readonly receipt: GarditReceipt;
  readonly nowMs?: number;
}

export interface ReconcileRequest {
  readonly idempotencyKey: string;
  readonly resolution: "COMMITTED" | "RELEASED";
  readonly actualAmountMicro?: bigint;
  readonly receipt?: GarditReceipt;
  readonly nowMs?: number;
}

export interface BucketUsage {
  readonly spentMicro: bigint;
  readonly reservedMicro: bigint;
  readonly count: number;
}

export interface StoreAdapter {
  reserve(req: ReserveRequest): Promise<ReserveOutcome>;
  settle(req: SettleRequest): Promise<SettleOutcome>;
  release(req: ReleaseRequest): Promise<void>;
  markAmbiguous(req: MarkAmbiguousRequest): Promise<void>;
  reconcile?(req: ReconcileRequest): Promise<void>;
  getReservation?(reservationId: string, nowMs?: number): Promise<ReservationRecord | undefined>;
  healthCheck?(): Promise<StoreHealthStatus>;
  getUsage?(bucketKey: string, window?: WindowUnit, nowMs?: number): Promise<BucketUsage>;
  checkIdempotency?(idempotencyKey: string, intentHash: string, nowMs?: number): Promise<ReserveOutcome | null>;

  // Atomic kill switches & single-use human approvals
  setKillSwitch(
    scope: string,
    active: boolean,
    opts?: { reason?: string; updatedBy?: string; nowMs?: number },
  ): Promise<KillSwitchRecord>;
  listKillSwitches(): Promise<readonly KillSwitchRecord[]>;

  createApproval(req: CreateApprovalRequest): Promise<ApprovalRecord>;
  getApproval(approvalId: string, nowMs?: number): Promise<ApprovalRecord | undefined>;
  decideApproval(req: DecideApprovalRequest): Promise<ApprovalRecord>;
  listApprovals(status?: ApprovalStatus, nowMs?: number): Promise<readonly ApprovalRecord[]>;
}

export function getWindowBounds(window: WindowUnit, nowMs: number): { windowStartMs: number; windowEndMs: number } {
  const d = new Date(nowMs);
  if (window === "minute") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), 0, 0);
    return { windowStartMs: start, windowEndMs: start + 60_000 };
  }
  if (window === "hour") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), 0, 0, 0);
    return { windowStartMs: start, windowEndMs: start + 3_600_000 };
  }
  if (window === "day") {
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
    return { windowStartMs: start, windowEndMs: start + 86_400_000 };
  }
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0);
  const nextMonth = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
  return { windowStartMs: start, windowEndMs: nextMonth };
}
