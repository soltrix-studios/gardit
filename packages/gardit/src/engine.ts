import { randomUUID } from "node:crypto";
import {
  AmbiguousStateError,
  ApprovalExpiredError,
  ApprovalRejectedError,
  ApprovalRequiredError,
  AuthError,
  BudgetExceededError,
  FactBindingError,
  GarditConflictError,
  GarditError,
  GarditReplayError,
  KillSwitchActiveError,
  StoreUnavailableError,
  VelocityExceededError,
} from "./errors.js";
import {
  validateAndBindIntent,
  type ActionIntent,
  type FactBindingPolicy,
  type NormalizedActionIntent,
} from "./fact-binding.js";
import { assertSafeMicroAmount, formatMicroMoney, validateMicroMoney, type MicroMoney } from "./money.js";
import {
  buildSignedReceipt,
  GENESIS_PREV_HASH,
  type GarditReceipt,
  type ReceiptDecision,
} from "./receipts.js";
import { MemoryStore } from "./stores/memory.js";
import type {
  ApprovalRecord,
  ApprovalStatus,
  BucketConstraint,
  DecideApprovalRequest,
  DimensionKey,
  KillSwitchRecord,
  ReconcileRequest,
  ReservationMetadata,
  ReservationRecord,
  StoreAdapter,
  StoreHealthStatus,
  WindowUnit,
} from "./stores/types.js";

export interface BucketLimitConfig {
  readonly dimension: DimensionKey;
  readonly window: WindowUnit;
  readonly maxAmount?: MicroMoney;
  readonly maxCount?: number;
}

export interface ApprovalDecision {
  readonly status: "approved" | "pending" | "denied";
  readonly challengeId?: string;
  readonly reason?: string;
}

export interface ApprovalConfig {
  readonly above: MicroMoney;
  /** Default TTL for pending human approvals in ms (default: 1_800_000 = 30 min). */
  readonly ttlMs?: number;
  readonly onRequired?: (ctx: {
    readonly intent: NormalizedActionIntent;
    readonly intentHash: string;
    readonly approvalId: string;
  }) => Promise<ApprovalDecision> | ApprovalDecision;
}

export type ErrorClassification = "deterministic_pre_effect" | "ambiguous";

export interface GarditConfig {
  readonly store?: StoreAdapter;
  readonly failMode?: "closed";
  readonly limits: {
    readonly perAction?: MicroMoney;
    readonly buckets?: readonly BucketLimitConfig[];
  };
  readonly factBinding?: FactBindingPolicy;
  readonly approval?: ApprovalConfig;
  readonly receipts?: {
    readonly signingKeyPem?: string;
    readonly initialReceipts?: readonly GarditReceipt[];
  };
  readonly classifyError?: (err: unknown) => ErrorClassification;
  readonly onDecision?: (receipt: GarditReceipt) => void | Promise<void>;
  readonly now?: () => number;
}

export interface FinalizeReservationOptions {
  readonly callerAgentId?: string;
  readonly isAdmin?: boolean;
}

export interface AuthorizationHandle {
  readonly reservationId: string;
  readonly intentHash: string;
  readonly intent: NormalizedActionIntent;
  settle(actual?: MicroMoney, externalRef?: string): Promise<GarditReceipt>;
  release(reason?: string): Promise<GarditReceipt>;
  markAmbiguous(reason?: string): Promise<GarditReceipt>;
}

export interface GuardOptions<TArgs, TResult> {
  readonly extract: (args: TArgs) => ActionIntent | Promise<ActionIntent>;
  readonly actualAmount?: (result: TResult, args: TArgs) => MicroMoney | undefined;
  readonly externalRef?: (result: TResult, args: TArgs) => string | undefined;
}

export interface GarditFirewall {
  guard<TArgs, TResult>(
    action: string,
    opts: GuardOptions<TArgs, TResult>,
    fn: (args: TArgs) => Promise<TResult>,
  ): (args: TArgs) => Promise<TResult>;

  authorize(rawIntent: ActionIntent): Promise<AuthorizationHandle>;

  reconcile(req: ReconcileRequest): Promise<void>;

  getReceipts(): readonly GarditReceipt[];
}

export interface GarditEngine extends GarditFirewall {
  setKillSwitch(
    scope: string,
    active: boolean,
    opts?: { reason?: string; updatedBy?: string },
  ): Promise<KillSwitchRecord>;
  listKillSwitches(): Promise<readonly KillSwitchRecord[]>;
  decideApproval(req: DecideApprovalRequest): Promise<ApprovalRecord>;
  listApprovals(status?: ApprovalStatus): Promise<readonly ApprovalRecord[]>;
  getApproval(approvalId: string): Promise<ApprovalRecord | undefined>;
  appendAuditEvent(params: {
    action: string;
    actorId: string;
    reason?: string;
    facts?: Record<string, unknown>;
  }): Promise<GarditReceipt>;
  settleById(
    reservationId: string,
    actual?: MicroMoney,
    externalRef?: string,
    opts?: FinalizeReservationOptions,
  ): Promise<GarditReceipt>;
  releaseById(
    reservationId: string,
    reason?: string,
    opts?: FinalizeReservationOptions,
  ): Promise<GarditReceipt>;
  markAmbiguousById(
    reservationId: string,
    reason?: string,
    opts?: FinalizeReservationOptions,
  ): Promise<GarditReceipt>;
  healthCheck(): Promise<StoreHealthStatus>;
  hydrateReceipts(receipts: readonly GarditReceipt[]): void;
  updateLimits(nextLimits: GarditConfig["limits"]): void;
  getLimits(): GarditConfig["limits"];
}

const DEFAULT_LEASE_TTL_MS = 300_000; // 5 minutes
const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000; // 24 hours
const DEFAULT_APPROVAL_TTL_MS = 1_800_000; // 30 minutes

function defaultClassifyError(err: unknown): ErrorClassification {
  if (err instanceof FactBindingError || err instanceof GarditError) {
    return "deterministic_pre_effect";
  }
  return "ambiguous";
}

function buildKillSwitchScopes(intent: NormalizedActionIntent): string[] {
  const scopes = ["global", `rail:${intent.rail}`];
  if (intent.dimensions.agent) {
    scopes.push(`agent:${intent.dimensions.agent}`);
  }
  if (intent.dimensions.user) {
    scopes.push(`user:${intent.dimensions.user}`);
  }
  if (intent.recipient) {
    scopes.push(`merchant:${intent.recipient}`);
  } else if (intent.dimensions.merchant) {
    scopes.push(`merchant:${intent.dimensions.merchant}`);
  }
  return Array.from(new Set(scopes));
}

function buildBucketConstraints(
  intent: NormalizedActionIntent,
  limits: readonly BucketLimitConfig[],
): BucketConstraint[] {
  const out: BucketConstraint[] = [];
  for (const b of limits) {
    const dimVal = intent.dimensions[b.dimension] ?? (b.dimension === "global" ? "global" : undefined);
    if (!dimVal) {
      throw new FactBindingError(
        "CHECK_11_DIMENSION_REQUIRED",
        `Bucket limit "${b.dimension}:${b.window}" requires dimensions.${b.dimension} on the ActionIntent.`,
        {
          hint: `Provide dimensions: { ${b.dimension}: "<identifier>" } when calling authorize() or guard().`,
        },
      );
    }
    if (b.maxAmount) {
      const lim = validateMicroMoney(b.maxAmount, `limits.buckets(${b.dimension}).maxAmount`);
      if (lim.currency !== intent.amount.currency) {
        throw new FactBindingError(
          "CHECK_02_CURRENCY_ALLOWLIST",
          `Currency mismatch on bucket "${b.dimension}:${b.window}": intent uses ${intent.amount.currency}, limit is configured in ${lim.currency}.`,
          {
            hint: `Convert or configure a matching ${intent.amount.currency} bucket limit.`,
          },
        );
      }
    }
    out.push({
      bucketKey: `${b.dimension}=${dimVal}`,
      window: b.window,
      maxAmountMicro: b.maxAmount?.microAmount,
      maxCount: b.maxCount,
    });
  }
  return out;
}

export function createGardit(config: GarditConfig): GarditEngine {
  if (config.failMode && config.failMode !== "closed") {
    throw new Error(`gardit strictly enforces failMode: "closed"`);
  }

  const store = config.store ?? new MemoryStore();
  let activeLimits = config.limits;
  const leaseTtlMs = config.factBinding?.reservationLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const idempotencyTtlMs = config.factBinding?.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
  const classifyError = config.classifyError ?? defaultClassifyError;
  const nowFn = config.now ?? (() => Date.now());
  const signingKeyPem = config.receipts?.signingKeyPem;

  const seedReceipts = config.receipts?.initialReceipts ?? [];
  const receiptLog: GarditReceipt[] = [...seedReceipts];
  let prevHash =
    seedReceipts.length > 0 ? seedReceipts[seedReceipts.length - 1]!.hash : GENESIS_PREV_HASH;

  async function emitReceipt(params: {
    receiptId?: string;
    intent: NormalizedActionIntent;
    intentHash: string;
    decision: ReceiptDecision;
    idempotencyState?: "IN_FLIGHT" | "COMMITTED" | "RELEASED" | "AMBIGUOUS";
    reserved: MicroMoney;
    settled: MicroMoney;
    externalRef?: string;
    reason?: string;
    actorId?: string;
    lateSettlement?: boolean;
  }): Promise<GarditReceipt> {
    const receipt = buildSignedReceipt({
      receiptId: params.receiptId ?? `rcpt_${randomUUID()}`,
      timestampMs: nowFn(),
      action: params.intent.action,
      rail: params.intent.rail,
      decision: params.decision,
      idempotencyState: params.idempotencyState,
      idempotencyKey: params.intent.idempotencyKey,
      intentHash: params.intentHash,
      recipient: params.intent.recipient,
      requested: params.intent.amount.microAmount > 0n ? params.intent.amount : undefined,
      reserved: params.reserved,
      settled: params.settled,
      dimensions: params.intent.dimensions,
      externalRef: params.externalRef,
      reason: params.reason,
      actorId: params.actorId,
      lateSettlement: params.lateSettlement,
      facts: params.intent.facts,
      prevHash,
      signingKeyPem,
    });
    prevHash = receipt.hash;
    receiptLog.push(receipt);

    if (config.onDecision) {
      await config.onDecision(receipt);
    }
    return receipt;
  }

  async function finalizeSettle(params: {
    reservationId: string;
    reservedAmount: MicroMoney;
    intent: NormalizedActionIntent;
    intentHash: string;
    buckets: readonly BucketConstraint[];
    actual?: MicroMoney;
    externalRef?: string;
  }): Promise<GarditReceipt> {
    const settledMoney = params.actual
      ? validateMicroMoney(params.actual, "actualAmount")
      : params.reservedAmount;
    if (settledMoney.currency !== params.reservedAmount.currency) {
      throw new FactBindingError(
        "CHECK_02_CURRENCY_ALLOWLIST",
        `Settlement currency ${settledMoney.currency} differs from reserved ${params.reservedAmount.currency}.`,
      );
    }
    assertSafeMicroAmount(settledMoney.microAmount, "settledAmount");

    const receiptId = `rcpt_${randomUUID()}`;
    const provisionalReceipt = buildSignedReceipt({
      receiptId,
      timestampMs: nowFn(),
      action: params.intent.action,
      rail: params.intent.rail,
      decision: "COMMITTED",
      idempotencyState: "COMMITTED",
      idempotencyKey: params.intent.idempotencyKey,
      intentHash: params.intentHash,
      recipient: params.intent.recipient,
      reserved: params.reservedAmount,
      settled: settledMoney,
      dimensions: params.intent.dimensions,
      externalRef: params.externalRef,
      facts: params.intent.facts,
      prevHash,
      signingKeyPem,
    });

    const settleOutcome = await store.settle({
      reservationId: params.reservationId,
      actualAmountMicro: settledMoney.microAmount,
      receipt: provisionalReceipt,
      buckets: params.buckets,
      nowMs: nowFn(),
    });

    if (settleOutcome.lateSettlement) {
      return emitReceipt({
        receiptId,
        intent: params.intent,
        intentHash: params.intentHash,
        decision: "COMMITTED",
        idempotencyState: "COMMITTED",
        reserved: params.reservedAmount,
        settled: settledMoney,
        externalRef: params.externalRef,
        lateSettlement: true,
      });
    }

    prevHash = provisionalReceipt.hash;
    receiptLog.push(provisionalReceipt);
    if (config.onDecision) {
      await config.onDecision(provisionalReceipt);
    }
    return provisionalReceipt;
  }

  async function finalizeRelease(params: {
    reservationId: string;
    reservedAmount: MicroMoney;
    intent: NormalizedActionIntent;
    intentHash: string;
    reason?: string;
  }): Promise<GarditReceipt> {
    const zero: MicroMoney = { microAmount: 0n, currency: params.reservedAmount.currency };
    await store.release({ reservationId: params.reservationId, reason: params.reason, nowMs: nowFn() });
    return emitReceipt({
      intent: params.intent,
      intentHash: params.intentHash,
      decision: "RELEASED",
      idempotencyState: "RELEASED",
      reserved: params.reservedAmount,
      settled: zero,
      reason: params.reason,
    });
  }

  async function finalizeAmbiguous(params: {
    reservationId: string;
    reservedAmount: MicroMoney;
    intent: NormalizedActionIntent;
    intentHash: string;
    reason?: string;
  }): Promise<GarditReceipt> {
    const zero: MicroMoney = { microAmount: 0n, currency: params.reservedAmount.currency };
    const receiptId = `rcpt_${randomUUID()}`;
    const receipt = buildSignedReceipt({
      receiptId,
      timestampMs: nowFn(),
      action: params.intent.action,
      rail: params.intent.rail,
      decision: "AMBIGUOUS",
      idempotencyState: "AMBIGUOUS",
      idempotencyKey: params.intent.idempotencyKey,
      intentHash: params.intentHash,
      recipient: params.intent.recipient,
      reserved: params.reservedAmount,
      settled: zero,
      dimensions: params.intent.dimensions,
      reason: params.reason,
      facts: params.intent.facts,
      prevHash,
      signingKeyPem,
    });
    await store.markAmbiguous({ reservationId: params.reservationId, receipt, nowMs: nowFn() });
    prevHash = receipt.hash;
    receiptLog.push(receipt);
    if (config.onDecision) {
      await config.onDecision(receipt);
    }
    return receipt;
  }

  async function authorize(rawIntent: ActionIntent): Promise<AuthorizationHandle> {
    const nowMs = nowFn();
    let bound: { intent: NormalizedActionIntent; intentHash: string };
    try {
      bound = validateAndBindIntent(rawIntent, {
        perActionLimit: activeLimits.perAction,
        policy: config.factBinding,
        nowMs,
      });
    } catch (err) {
      if (err instanceof FactBindingError) {
        const fallbackIntent: NormalizedActionIntent = {
          action: rawIntent?.action ?? "unknown",
          rail: rawIntent?.rail ?? "unknown",
          amount:
            rawIntent?.amount && typeof rawIntent.amount.microAmount === "bigint"
              ? {
                  microAmount: rawIntent.amount.microAmount >= 0n ? rawIntent.amount.microAmount : 0n,
                  currency: rawIntent.amount.currency ?? "USD",
                }
              : { microAmount: 0n, currency: "USD" },
          dimensions: Object.fromEntries(
            Object.entries(rawIntent?.dimensions ?? {}).filter(([, v]) => typeof v === "string"),
          ) as Record<string, string>,
        };
        const rcpt = await emitReceipt({
          intent: fallbackIntent,
          intentHash: "0".repeat(64),
          decision: "DENIED_FACT_BINDING",
          reserved: { microAmount: 0n, currency: fallbackIntent.amount.currency },
          settled: { microAmount: 0n, currency: fallbackIntent.amount.currency },
          reason: err.message,
        });
        throw new FactBindingError(err.checkId, err.message, {
          hint: err.hint,
          receipt: rcpt,
          details: err.details,
        });
      }
      throw err;
    }

    const { intent, intentHash } = bound;
    const zero: MicroMoney = { microAmount: 0n, currency: intent.amount.currency };

    // Build & validate bucket constraints before hitting store
    let buckets: BucketConstraint[];
    try {
      buckets = buildBucketConstraints(intent, activeLimits.buckets ?? []);
    } catch (err) {
      if (err instanceof FactBindingError) {
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_FACT_BINDING",
          reserved: zero,
          settled: zero,
          reason: err.message,
        });
        throw new FactBindingError(err.checkId, err.message, {
          hint: err.hint,
          receipt: rcpt,
          details: err.details,
        });
      }
      throw err;
    }

    const killSwitchScopes = buildKillSwitchScopes(intent);

    async function throwForFailedOutcome(outcome: Exclude<Awaited<ReturnType<StoreAdapter["reserve"]>>, { ok: true }>): Promise<never> {
      if (outcome.code === "KILL_SWITCH_ACTIVE") {
        const scope = outcome.killScope ?? "global";
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_KILL_SWITCH",
          reserved: zero,
          settled: zero,
          reason: `Kill switch "${scope}" active${outcome.killReason ? `: ${outcome.killReason}` : ""}`,
        });
        throw new KillSwitchActiveError(scope, outcome.killReason, { receipt: rcpt });
      }
      if (outcome.code === "APPROVAL_REJECTED") {
        const apprId = outcome.approvalId ?? intent.approvalId ?? "unknown";
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_APPROVAL",
          reserved: zero,
          settled: zero,
          reason: `Approval "${apprId}" rejected${outcome.approvalReason ? `: ${outcome.approvalReason}` : ""}`,
        });
        throw new ApprovalRejectedError(apprId, outcome.approvalReason, { receipt: rcpt });
      }
      if (outcome.code === "APPROVAL_EXPIRED") {
        const apprId = outcome.approvalId ?? intent.approvalId ?? "unknown";
        const expIso = outcome.approvalExpiredAtMs
          ? new Date(outcome.approvalExpiredAtMs).toISOString()
          : undefined;
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_APPROVAL",
          reserved: zero,
          settled: zero,
          reason: `Approval "${apprId}" expired${expIso ? ` at ${expIso}` : ""}`,
        });
        throw new ApprovalExpiredError(apprId, expIso, { receipt: rcpt });
      }
      if (
        outcome.code === "APPROVAL_NOT_FOUND" ||
        outcome.code === "APPROVAL_PENDING" ||
        outcome.code === "APPROVAL_ALREADY_CONSUMED" ||
        outcome.code === "APPROVAL_INTENT_MISMATCH" ||
        outcome.code === "APPROVAL_AGENT_MISMATCH"
      ) {
        const apprId = outcome.approvalId ?? intent.approvalId ?? "unknown";
        const msgMap: Record<string, string> = {
          APPROVAL_NOT_FOUND: `Approval "${apprId}" was not found.`,
          APPROVAL_PENDING: `Approval "${apprId}" is still PENDING human review.`,
          APPROVAL_ALREADY_CONSUMED: `Approval "${apprId}" has already been consumed (single-use enforcement).`,
          APPROVAL_INTENT_MISMATCH: `Approval "${apprId}" does not match the submitted intentHash (amount, recipient, or facts changed).`,
          APPROVAL_AGENT_MISMATCH: `Approval "${apprId}" belongs to a different agentId and cannot be redeemed by "${intent.dimensions.agent ?? "unknown"}".`,
        };
        const hintMap: Record<string, string> = {
          APPROVAL_NOT_FOUND: "Check the approvalId from the 202 APPROVAL_REQUIRED response.",
          APPROVAL_PENDING: "Wait for an authorized reviewer to approve it in the Gardit dashboard before resuming.",
          APPROVAL_ALREADY_CONSUMED: "Single-use approvals cannot be replayed. Submit a new action request if another payment is needed.",
          APPROVAL_INTENT_MISMATCH: "Do not alter amount, recipient, currency, or facts when resuming with an approvalId.",
          APPROVAL_AGENT_MISMATCH: "Only the agent that requested the approval may redeem it.",
        };
        const msg = msgMap[outcome.code] ?? `Approval error: ${outcome.code}`;
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_APPROVAL",
          reserved: zero,
          settled: zero,
          reason: msg,
        });
        throw new GarditError(outcome.code, msg, {
          hint: hintMap[outcome.code],
          receipt: rcpt,
          details: { approvalId: apprId, intentHash },
        });
      }
      if (outcome.code === "ALREADY_COMMITTED") {
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_REPLAY",
          idempotencyState: "COMMITTED",
          reserved: zero,
          settled: zero,
          reason: `Idempotency key already committed (originalReceiptId=${outcome.originalReceiptId})`,
        });
        throw new GarditReplayError(
          outcome.originalReceiptId,
          `Duplicate action blocked: idempotencyKey "${intent.idempotencyKey}" already committed under receipt "${outcome.originalReceiptId}".`,
          { originalReceipt: outcome.cachedReceipt, receipt: rcpt },
        );
      }
      if (outcome.code === "IN_FLIGHT_DUPLICATE" || outcome.code === "IDEMPOTENCY_CONFLICT") {
        const errCode = outcome.code === "IN_FLIGHT_DUPLICATE" ? "IDEMPOTENCY_IN_FLIGHT" : "IDEMPOTENCY_CONFLICT";
        const msg =
          errCode === "IDEMPOTENCY_IN_FLIGHT"
            ? `Concurrent duplicate blocked: idempotencyKey "${intent.idempotencyKey}" is currently IN_FLIGHT on another worker.`
            : `Idempotency conflict: key "${intent.idempotencyKey}" was already used with a different intent payload.`;
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_CONFLICT",
          idempotencyState: outcome.idempotencyState ?? "IN_FLIGHT",
          reserved: zero,
          settled: zero,
          reason: msg,
        });
        throw new GarditConflictError(errCode, outcome.idempotencyState ?? "IN_FLIGHT", msg, {
          receipt: rcpt,
        });
      }
      if (outcome.code === "AMBIGUOUS_LOCKED") {
        const msg = `Idempotency key "${intent.idempotencyKey}" is locked in AMBIGUOUS state after an uncertain previous failure/timeout.`;
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_AMBIGUOUS",
          idempotencyState: "AMBIGUOUS",
          reserved: zero,
          settled: zero,
          reason: msg,
        });
        throw new AmbiguousStateError(intent.idempotencyKey ?? "unknown", msg, { receipt: rcpt });
      }
      if (outcome.code === "VELOCITY_EXCEEDED") {
        const bucket = outcome.bucket ?? "unknown";
        const msg = `Rate/velocity limit exceeded on bucket "${bucket}" for "${intent.action}".`;
        const rcpt = await emitReceipt({
          intent,
          intentHash,
          decision: "DENIED_VELOCITY",
          reserved: zero,
          settled: zero,
          reason: msg,
        });
        throw new VelocityExceededError(bucket, msg, { receipt: rcpt });
      }

      const bucket = outcome.bucket ?? "unknown";
      const remaining = outcome.remainingMicro ?? 0n;
      const requestedFmt = formatMicroMoney(intent.amount);
      const remainingFmt = formatMicroMoney({ microAmount: remaining, currency: intent.amount.currency });
      const msg = `Budget exceeded on "${bucket}": requested ${requestedFmt} ${intent.amount.currency}, only ${remainingFmt} ${intent.amount.currency} remaining.`;
      const rcpt = await emitReceipt({
        intent,
        intentHash,
        decision: "DENIED_BUDGET",
        reserved: zero,
        settled: zero,
        reason: msg,
      });
      throw new BudgetExceededError(bucket, remaining, msg, { receipt: rcpt });
    }

    // Check active kill switches FIRST (wrap in fail-closed StoreUnavailableError)
    let activeSwitches;
    try {
      activeSwitches = await store.listKillSwitches();
    } catch (err) {
      if (err instanceof StoreUnavailableError) throw err;
      throw new StoreUnavailableError(
        `Store listKillSwitches failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
    const matchedKill = activeSwitches.find((ks) => ks.active && killSwitchScopes.includes(ks.scope));
    if (matchedKill) {
      const rcpt = await emitReceipt({
        intent,
        intentHash,
        decision: "DENIED_KILL_SWITCH",
        reserved: zero,
        settled: zero,
        reason: `Kill switch "${matchedKill.scope}" active${matchedKill.reason ? `: ${matchedKill.reason}` : ""}`,
      });
      throw new KillSwitchActiveError(matchedKill.scope, matchedKill.reason, { receipt: rcpt });
    }

    // Check idempotency BEFORE creating a new PENDING approval (prevents replay loops from spamming approvals)
    if (intent.idempotencyKey && store.checkIdempotency) {
      let preIdem;
      try {
        preIdem = await store.checkIdempotency(intent.idempotencyKey, intentHash, nowMs);
      } catch (err) {
        if (err instanceof StoreUnavailableError) throw err;
        throw new StoreUnavailableError(
          `Store checkIdempotency failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
          err,
        );
      }
      if (preIdem && !preIdem.ok) {
        await throwForFailedOutcome(preIdem);
      }
    }

    // Approval threshold check (non-blocking; ZERO budget reserved while PENDING!)
    if (config.approval && !intent.approvalId) {
      const above = validateMicroMoney(config.approval.above, "approval.above");
      if (above.currency === intent.amount.currency && intent.amount.microAmount > above.microAmount) {
        const candidateApprovalId = `appr_${randomUUID()}`;
        let decision: ApprovalDecision = { status: "pending", challengeId: candidateApprovalId };
        if (config.approval.onRequired) {
          decision = await config.approval.onRequired({
            intent,
            intentHash,
            approvalId: candidateApprovalId,
          });
        }
        if (decision.status === "denied") {
          const rcpt = await emitReceipt({
            intent,
            intentHash,
            decision: "DENIED_APPROVAL",
            reserved: zero,
            settled: zero,
            reason: decision.reason ?? "Denied by approval policy callback",
          });
          throw new ApprovalRejectedError(candidateApprovalId, decision.reason, { receipt: rcpt });
        }
        if (decision.status !== "approved") {
          const ttlMs = config.approval.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
          let approvalRecord;
          try {
            approvalRecord = await store.createApproval({
              approvalId: decision.challengeId ?? candidateApprovalId,
              intentHash,
              agentId: intent.dimensions.agent,
              action: intent.action,
              rail: intent.rail,
              amountMicro: intent.amount.microAmount,
              currency: intent.amount.currency,
              recipient: intent.recipient,
              ttlMs,
              facts: intent.facts,
              nowMs,
            });
          } catch (err) {
            if (err instanceof StoreUnavailableError) throw err;
            throw new StoreUnavailableError(
              `Store createApproval failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
              err,
            );
          }

          const amountFormatted = formatMicroMoney(intent.amount);
          const aboveFormatted = formatMicroMoney(above);
          const expiresAtIso = new Date(approvalRecord.expiresAtMs).toISOString();
          const reason =
            decision.reason ??
            `Action "${intent.action}" for ${amountFormatted} ${intent.amount.currency} exceeds the ${aboveFormatted} ${above.currency} human-approval threshold.`;

          const rcpt = await emitReceipt({
            intent,
            intentHash,
            decision: "APPROVAL_REQUIRED",
            reserved: zero,
            settled: zero,
            reason,
          });
          throw new ApprovalRequiredError(
            intentHash,
            intent.amount.microAmount,
            intent.amount.currency,
            reason,
            {
              approvalId: approvalRecord.approvalId,
              challengeId: approvalRecord.approvalId,
              amountFormatted,
              expiresAtIso,
              receipt: rcpt,
            },
          );
        }
      }
    }

    const metadata: ReservationMetadata = {
      action: intent.action,
      rail: intent.rail,
      ...(intent.dimensions.agent ? { agentId: intent.dimensions.agent } : {}),
      ...(intent.recipient ? { recipient: intent.recipient } : {}),
      dimensions: { ...intent.dimensions },
      ...(intent.facts ? { facts: intent.facts } : {}),
    };

    const reservationId = `res_${randomUUID()}`;
    let outcome;
    try {
      outcome = await store.reserve({
        reservationId,
        amountMicro: intent.amount.microAmount,
        currency: intent.amount.currency,
        intentHash,
        idempotencyKey: intent.idempotencyKey,
        idempotencyTtlMs,
        leaseTtlMs,
        buckets,
        killSwitchScopes,
        approvalId: intent.approvalId,
        requestingAgentId: intent.dimensions.agent,
        metadata,
        nowMs,
      });
    } catch (err) {
      if (err instanceof StoreUnavailableError) throw err;
      throw new StoreUnavailableError(
        `Store reserve failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (!outcome.ok) {
      await throwForFailedOutcome(outcome);
    }

    let finalized = false;

    return {
      reservationId,
      intentHash,
      intent,
      async settle(actual?: MicroMoney, externalRef?: string): Promise<GarditReceipt> {
        if (finalized) {
          throw new GarditError(
            "INTERNAL_GUARD_ERROR",
            `Reservation "${reservationId}" has already been finalized.`,
          );
        }
        finalized = true;
        return finalizeSettle({
          reservationId,
          reservedAmount: intent.amount,
          intent,
          intentHash,
          buckets,
          actual,
          externalRef,
        });
      },

      async release(reason?: string): Promise<GarditReceipt> {
        if (finalized) {
          throw new GarditError(
            "INTERNAL_GUARD_ERROR",
            `Reservation "${reservationId}" has already been finalized.`,
          );
        }
        finalized = true;
        return finalizeRelease({
          reservationId,
          reservedAmount: intent.amount,
          intent,
          intentHash,
          reason,
        });
      },

      async markAmbiguous(reason?: string): Promise<GarditReceipt> {
        if (finalized) {
          throw new GarditError(
            "INTERNAL_GUARD_ERROR",
            `Reservation "${reservationId}" has already been finalized.`,
          );
        }
        finalized = true;
        return finalizeAmbiguous({
          reservationId,
          reservedAmount: intent.amount,
          intent,
          intentHash,
          reason,
        });
      },
    };
  }

  async function loadOwnedReservation(
    reservationId: string,
    opts?: FinalizeReservationOptions,
  ): Promise<{
    record: ReservationRecord;
    intent: NormalizedActionIntent;
    reservedAmount: MicroMoney;
    buckets: readonly BucketConstraint[];
  }> {
    if (!store.getReservation) {
      throw new StoreUnavailableError("Configured store does not implement getReservation()");
    }
    const record = await store.getReservation(reservationId, nowFn());
    if (!record) {
      throw new GarditError("INTERNAL_GUARD_ERROR", `Unknown reservation "${reservationId}".`, {
        hint: "Verify reservationId returned by /v1/authorize.",
      });
    }
    if (!opts?.isAdmin) {
      if (!opts?.callerAgentId || !record.agentId || record.agentId !== opts.callerAgentId) {
        throw new AuthError(
          "AUTH_AGENT_MISMATCH",
          `Agent "${opts?.callerAgentId ?? "unknown"}" cannot finalize reservation "${reservationId}" owned by "${record.agentId ?? "unassigned"}".`,
          {
            hint: "An agent API key may only settle, release, or mark ambiguous its own reservations.",
          },
        );
      }
    }

    const reservedAmount: MicroMoney = { microAmount: record.amountMicro, currency: record.currency };
    const dims: Record<string, string> = { ...(record.metadata?.dimensions ?? {}) };
    if (record.agentId && !dims.agent) {
      dims.agent = record.agentId;
    }
    const intent: NormalizedActionIntent = {
      action: record.metadata?.action ?? "unknown",
      rail: record.metadata?.rail ?? "custom",
      amount: reservedAmount,
      ...(record.metadata?.recipient ? { recipient: record.metadata.recipient } : {}),
      dimensions: dims,
      ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
      ...(record.metadata?.facts ? { facts: record.metadata.facts } : {}),
    };
    const buckets = buildBucketConstraints(intent, activeLimits.buckets ?? []);
    return { record, intent, reservedAmount, buckets };
  }

  function guard<TArgs, TResult>(
    action: string,
    opts: GuardOptions<TArgs, TResult>,
    fn: (args: TArgs) => Promise<TResult>,
  ): (args: TArgs) => Promise<TResult> {
    return async (args: TArgs): Promise<TResult> => {
      const extracted = await opts.extract(args);
      const intent: ActionIntent = {
        ...extracted,
        action: extracted.action || action,
      };
      const handle = await authorize(intent);

      try {
        const result = await fn(args);
        const actual = opts.actualAmount ? opts.actualAmount(result, args) : undefined;
        const extRef = opts.externalRef ? opts.externalRef(result, args) : undefined;
        await handle.settle(actual, extRef);
        return result;
      } catch (err) {
        const classification = classifyError(err);
        const reason = err instanceof Error ? err.message : String(err);
        if (classification === "deterministic_pre_effect") {
          await handle.release(reason);
        } else {
          await handle.markAmbiguous(reason);
        }
        throw err;
      }
    };
  }

  return {
    guard,
    authorize,
    async reconcile(req: ReconcileRequest): Promise<void> {
      if (!store.reconcile) {
        throw new StoreUnavailableError("Configured store does not implement reconcile()");
      }
      await store.reconcile({ ...req, nowMs: req.nowMs ?? nowFn() });
    },
    getReceipts(): readonly GarditReceipt[] {
      return receiptLog;
    },
    async setKillSwitch(scope, active, opts) {
      return store.setKillSwitch(scope, active, { ...opts, nowMs: nowFn() });
    },
    async listKillSwitches() {
      return store.listKillSwitches();
    },
    async decideApproval(req) {
      return store.decideApproval({ ...req, nowMs: req.nowMs ?? nowFn() });
    },
    async listApprovals(status) {
      return store.listApprovals(status, nowFn());
    },
    async getApproval(approvalId) {
      return store.getApproval(approvalId, nowFn());
    },
    async appendAuditEvent(params) {
      return emitReceipt({
        intent: {
          action: params.action,
          rail: "control-plane",
          amount: { microAmount: 0n, currency: "USD" },
          dimensions: { actor: params.actorId },
          facts: params.facts,
        },
        intentHash: "0".repeat(64),
        decision: "ADMIN_MUTATION",
        reserved: { microAmount: 0n, currency: "USD" },
        settled: { microAmount: 0n, currency: "USD" },
        reason: params.reason,
        actorId: params.actorId,
      });
    },
    async settleById(reservationId, actual, externalRef, opts) {
      const { record, intent, reservedAmount, buckets } = await loadOwnedReservation(reservationId, opts);
      if (record.status === "SETTLED") {
        throw new GarditError(
          "INTERNAL_GUARD_ERROR",
          `Reservation "${reservationId}" has already been finalized (SETTLED).`,
          { hint: "Ensure /v1/settle is called only once per reservation." },
        );
      }
      return finalizeSettle({
        reservationId,
        reservedAmount,
        intent,
        intentHash: record.intentHash,
        buckets,
        actual,
        externalRef,
      });
    },
    async releaseById(reservationId, reason, opts) {
      const { record, intent, reservedAmount } = await loadOwnedReservation(reservationId, opts);
      if (record.status !== "RESERVED") {
        throw new GarditError(
          "INTERNAL_GUARD_ERROR",
          `Reservation "${reservationId}" has already been finalized (${record.status}).`,
          { hint: "Verify reservationId from /v1/authorize and ensure release is called only once." },
        );
      }
      return finalizeRelease({
        reservationId,
        reservedAmount,
        intent,
        intentHash: record.intentHash,
        reason,
      });
    },
    async markAmbiguousById(reservationId, reason, opts) {
      const { record, intent, reservedAmount } = await loadOwnedReservation(reservationId, opts);
      if (record.status !== "RESERVED") {
        throw new GarditError(
          "INTERNAL_GUARD_ERROR",
          `Reservation "${reservationId}" has already been finalized (${record.status}).`,
          { hint: "Verify reservationId from /v1/authorize and ensure ambiguous is called only once." },
        );
      }
      return finalizeAmbiguous({
        reservationId,
        reservedAmount,
        intent,
        intentHash: record.intentHash,
        reason,
      });
    },
    async healthCheck() {
      if (!store.healthCheck) {
        return { ok: true, store: "custom" };
      }
      return store.healthCheck();
    },
    hydrateReceipts(receipts) {
      if (receipts.length === 0) return;
      receiptLog.length = 0;
      receiptLog.push(...receipts);
      prevHash = receipts[receipts.length - 1]!.hash;
    },
    updateLimits(nextLimits) {
      activeLimits = nextLimits;
    },
    getLimits() {
      return activeLimits;
    },
  };
}
