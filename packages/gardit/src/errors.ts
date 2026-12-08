import type { GarditReceipt } from "./receipts.js";
import type { IdempotencyState } from "./stores/types.js";

export type GarditErrorCode =
  | "FACT_BINDING_FAILED"
  | "BUDGET_EXCEEDED"
  | "VELOCITY_EXCEEDED"
  | "KILL_SWITCH_ACTIVE"
  | "IDEMPOTENCY_IN_FLIGHT"
  | "IDEMPOTENCY_CONFLICT"
  | "IDEMPOTENCY_REPLAY"
  | "IDEMPOTENCY_AMBIGUOUS"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_REJECTED"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_NOT_FOUND"
  | "APPROVAL_PENDING"
  | "APPROVAL_ALREADY_CONSUMED"
  | "APPROVAL_INTENT_MISMATCH"
  | "APPROVAL_AGENT_MISMATCH"
  | "AUTH_INVALID_KEY"
  | "AUTH_INSUFFICIENT_SCOPE"
  | "AUTH_AGENT_MISMATCH"
  | "STORE_UNAVAILABLE"
  | "INTERNAL_GUARD_ERROR";

export interface GarditErrorOptions {
  readonly hint?: string;
  readonly receipt?: GarditReceipt;
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class GarditError extends Error {
  readonly code: GarditErrorCode | string;
  readonly hint: string;
  readonly receipt?: GarditReceipt;
  readonly details?: Record<string, unknown>;

  constructor(code: GarditErrorCode | string, message: string, opts?: GarditErrorOptions) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.hint = opts?.hint ?? "Check your Gardit policy configuration and audit receipts for details.";
    this.receipt = opts?.receipt;
    this.details = opts?.details;
  }

  /** Human-readable multi-line diagnostic string with exact code, reason, and remediation hint. */
  format(): string {
    return `[GARDIT:${this.code}] ${this.message}\n  Hint: ${this.hint}`;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      hint: this.hint,
      ...(this.details ? { details: this.details } : {}),
      ...(this.receipt ? { receipt: this.receipt } : {}),
    };
  }
}

export class FactBindingError extends GarditError {
  readonly checkId: string;

  constructor(
    checkId: string,
    message: string,
    opts?: { hint?: string; receipt?: GarditReceipt; details?: Record<string, unknown> },
  ) {
    super("FACT_BINDING_FAILED", message, {
      hint:
        opts?.hint ??
        `Verify the intent's recipient, currency, splits, quote freshness, origin, and idempotencyKey satisfy your factBinding policy (${checkId}).`,
      receipt: opts?.receipt,
      details: { checkId, ...(opts?.details ?? {}) },
    });
    this.checkId = checkId;
  }
}

export class BudgetExceededError extends GarditError {
  readonly bucket: string;
  readonly remainingMicro: string;

  constructor(
    bucket: string,
    remainingMicro: bigint,
    message: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    super("BUDGET_EXCEEDED", message, {
      hint:
        opts?.hint ??
        `Reduce the action amount or ask an admin to raise the "${bucket}" budget cap in the Gardit dashboard. Rejected calls do not consume velocity quota.`,
      receipt: opts?.receipt,
      details: { bucket, remainingMicro: remainingMicro.toString(10) },
    });
    this.bucket = bucket;
    this.remainingMicro = remainingMicro.toString(10);
  }
}

export class VelocityExceededError extends GarditError {
  readonly bucket: string;

  constructor(
    bucket: string,
    message: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    super("VELOCITY_EXCEEDED", message, {
      hint:
        opts?.hint ??
        `Agent exceeded the action count cap on "${bucket}". Pause and wait for the current time window to roll over before retrying.`,
      receipt: opts?.receipt,
      details: { bucket },
    });
    this.bucket = bucket;
  }
}

export class KillSwitchActiveError extends GarditError {
  readonly scope: string;
  readonly reason?: string;

  constructor(
    scope: string,
    reason?: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    const msg = `Execution halted: emergency kill switch "${scope}" is active${reason ? ` (${reason})` : ""}.`;
    super("KILL_SWITCH_ACTIVE", msg, {
      hint:
        opts?.hint ??
        `All matching money-moving actions (including pending approval resumes) are blocked until an admin clears kill switch "${scope}".`,
      receipt: opts?.receipt,
      details: { scope, ...(reason ? { reason } : {}) },
    });
    this.scope = scope;
    this.reason = reason;
  }
}

export class GarditConflictError extends GarditError {
  readonly idempotencyState: IdempotencyState;

  constructor(
    code: "IDEMPOTENCY_IN_FLIGHT" | "IDEMPOTENCY_CONFLICT",
    idempotencyState: IdempotencyState,
    message: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    const defaultHint =
      code === "IDEMPOTENCY_IN_FLIGHT"
        ? "Another worker is currently executing this exact idempotencyKey. Wait for it to finish instead of launching parallel retries."
        : "This idempotencyKey was already used with different payment/action parameters. Generate a fresh idempotencyKey for distinct actions.";
    super(code, message, {
      hint: opts?.hint ?? defaultHint,
      receipt: opts?.receipt,
      details: { idempotencyState },
    });
    this.idempotencyState = idempotencyState;
  }
}

export class GarditReplayError extends GarditError {
  readonly originalReceiptId: string;
  readonly originalReceipt?: GarditReceipt;

  constructor(
    originalReceiptId: string,
    message: string,
    opts?: { hint?: string; originalReceipt?: GarditReceipt; receipt?: GarditReceipt },
  ) {
    super("IDEMPOTENCY_REPLAY", message, {
      hint:
        opts?.hint ??
        `This action already committed under receipt "${originalReceiptId}". Do not retry; inspect the original receipt instead.`,
      receipt: opts?.receipt ?? opts?.originalReceipt,
      details: { originalReceiptId },
    });
    this.originalReceiptId = originalReceiptId;
    this.originalReceipt = opts?.originalReceipt;
  }
}

export class AmbiguousStateError extends GarditError {
  readonly idempotencyKey: string;

  constructor(
    idempotencyKey: string,
    message: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    super("IDEMPOTENCY_AMBIGUOUS", message, {
      hint:
        opts?.hint ??
        `The previous attempt timed out or failed ambiguously and may have settled downstream. Verify the external provider (Stripe/chain) and call reconcile("${idempotencyKey}", "COMMITTED" | "RELEASED") before retrying.`,
      receipt: opts?.receipt,
      details: { idempotencyKey, idempotencyState: "AMBIGUOUS" },
    });
    this.idempotencyKey = idempotencyKey;
  }
}

export class ApprovalRequiredError extends GarditError {
  readonly approvalId: string;
  readonly intentHash: string;
  readonly challengeId?: string;
  readonly amountMicro: string;
  readonly amountFormatted: string;
  readonly currency: string;
  readonly expiresAtIso?: string;

  constructor(
    intentHash: string,
    amountMicro: bigint,
    currency: string,
    message: string,
    opts?: {
      approvalId?: string;
      challengeId?: string;
      amountFormatted?: string;
      expiresAtIso?: string;
      hint?: string;
      receipt?: GarditReceipt;
    },
  ) {
    const approvalId = opts?.approvalId ?? opts?.challengeId ?? intentHash;
    const amountFormatted = opts?.amountFormatted ?? amountMicro.toString(10);
    super("APPROVAL_REQUIRED", message, {
      hint:
        opts?.hint ??
        `Human approval is required before budget is reserved. Have an authorized reviewer approve "${approvalId}"${opts?.expiresAtIso ? ` before ${opts.expiresAtIso}` : ""}, then retry the exact same intent with approvalId: "${approvalId}".`,
      receipt: opts?.receipt,
      details: {
        approvalId,
        intentHash,
        amountMicro: amountMicro.toString(10),
        amountFormatted,
        currency,
        ...(opts?.expiresAtIso ? { expiresAtIso: opts.expiresAtIso } : {}),
        ...(opts?.challengeId ? { challengeId: opts.challengeId } : {}),
      },
    });
    this.approvalId = approvalId;
    this.intentHash = intentHash;
    this.challengeId = opts?.challengeId ?? approvalId;
    this.amountMicro = amountMicro.toString(10);
    this.amountFormatted = amountFormatted;
    this.currency = currency;
    this.expiresAtIso = opts?.expiresAtIso;
  }
}

export class ApprovalRejectedError extends GarditError {
  readonly approvalId: string;
  readonly reason?: string;

  constructor(
    approvalId: string,
    reason?: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    super(
      "APPROVAL_REJECTED",
      `Approval "${approvalId}" was rejected by a human reviewer${reason ? `: ${reason}` : "."}`,
      {
        hint:
          opts?.hint ??
          "This request was explicitly denied (terminal). Do not retry automatically; inform the user or request a new task.",
        receipt: opts?.receipt,
        details: { approvalId, ...(reason ? { reason } : {}) },
      },
    );
    this.approvalId = approvalId;
    this.reason = reason;
  }
}

export class ApprovalExpiredError extends GarditError {
  readonly approvalId: string;
  readonly expiredAtIso?: string;

  constructor(
    approvalId: string,
    expiredAtIso?: string,
    opts?: { hint?: string; receipt?: GarditReceipt },
  ) {
    super(
      "APPROVAL_EXPIRED",
      `Approval "${approvalId}" expired${expiredAtIso ? ` at ${expiredAtIso}` : ""}.`,
      {
        hint:
          opts?.hint ??
          "Submit a new action intent without the expired approvalId to request a fresh human approval.",
        receipt: opts?.receipt,
        details: { approvalId, ...(expiredAtIso ? { expiredAtIso } : {}) },
      },
    );
    this.approvalId = approvalId;
    this.expiredAtIso = expiredAtIso;
  }
}

export class AuthError extends GarditError {
  constructor(
    code: "AUTH_INVALID_KEY" | "AUTH_INSUFFICIENT_SCOPE" | "AUTH_AGENT_MISMATCH",
    message: string,
    opts?: { hint?: string; details?: Record<string, unknown> },
  ) {
    const defaultHint =
      code === "AUTH_INVALID_KEY"
        ? "Provide a valid Authorization: Bearer grdt_agent_... / grdt_admin_... key or valid UI session cookie."
        : code === "AUTH_INSUFFICIENT_SCOPE"
          ? "This endpoint requires an admin key (grdt_admin_...) or authenticated Control Plane UI session with CSRF header."
          : "Agent API keys are strictly bound to their assigned agentId server-side and cannot act on behalf of another agent.";
    super(code, message, {
      hint: opts?.hint ?? defaultHint,
      details: opts?.details,
    });
  }
}

export class StoreUnavailableError extends GarditError {
  constructor(message: string, cause?: unknown, hint?: string) {
    super("STORE_UNAVAILABLE", message, {
      hint:
        hint ??
        "Gardit failed closed because the budget/state store (Redis/Postgres/Control Plane) could not be reached. Verify store connectivity before retrying.",
      cause,
    });
  }
}
