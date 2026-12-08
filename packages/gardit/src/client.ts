import type { AuthorizationHandle, ErrorClassification, GarditFirewall, GuardOptions } from "./engine.js";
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
import type { ActionIntent, NormalizedActionIntent } from "./fact-binding.js";
import { serializeMicroMoney, validateMicroMoney, type MicroMoney } from "./money.js";
import type { GarditReceipt } from "./receipts.js";
import type { ReconcileRequest } from "./stores/types.js";

export interface GarditClientConfig {
  readonly endpoint: string;
  readonly apiKey: string;
  readonly timeoutMs?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly classifyError?: (err: unknown) => ErrorClassification;
}

interface RemoteErrorPayload {
  readonly error?: {
    readonly code?: string;
    readonly message?: string;
    readonly hint?: string;
    readonly details?: Record<string, unknown>;
    readonly receipt?: GarditReceipt;
  };
}

function hydrateRemoteError(status: number, body: RemoteErrorPayload): GarditError {
  const err = body?.error ?? {};
  const code = err.code ?? `HTTP_${status}`;
  const message = err.message ?? `Gardit control plane rejected request with HTTP ${status}.`;
  const hint = err.hint;
  const details = err.details ?? {};
  const receipt = err.receipt;

  switch (code) {
    case "KILL_SWITCH_ACTIVE":
      return new KillSwitchActiveError(
        String(details.scope ?? "global"),
        details.reason ? String(details.reason) : undefined,
        { hint, receipt },
      );
    case "BUDGET_EXCEEDED":
      return new BudgetExceededError(
        String(details.bucket ?? "unknown"),
        BigInt(String(details.remainingMicro ?? "0")),
        message,
        { hint, receipt },
      );
    case "VELOCITY_EXCEEDED":
      return new VelocityExceededError(String(details.bucket ?? "unknown"), message, { hint, receipt });
    case "FACT_BINDING_FAILED":
      return new FactBindingError(String(details.checkId ?? "CHECK_REMOTE"), message, {
        hint,
        receipt,
        details,
      });
    case "APPROVAL_REQUIRED":
      return new ApprovalRequiredError(
        String(details.intentHash ?? ""),
        BigInt(String(details.amountMicro ?? "0")),
        String(details.currency ?? "USD"),
        message,
        {
          approvalId: details.approvalId ? String(details.approvalId) : undefined,
          challengeId: details.challengeId ? String(details.challengeId) : undefined,
          amountFormatted: details.amountFormatted ? String(details.amountFormatted) : undefined,
          expiresAtIso: details.expiresAtIso ? String(details.expiresAtIso) : undefined,
          hint,
          receipt,
        },
      );
    case "APPROVAL_REJECTED":
      return new ApprovalRejectedError(
        String(details.approvalId ?? "unknown"),
        details.reason ? String(details.reason) : undefined,
        { hint, receipt },
      );
    case "APPROVAL_EXPIRED":
      return new ApprovalExpiredError(
        String(details.approvalId ?? "unknown"),
        details.expiredAtIso ? String(details.expiredAtIso) : undefined,
        { hint, receipt },
      );
    case "IDEMPOTENCY_IN_FLIGHT":
    case "IDEMPOTENCY_CONFLICT":
      return new GarditConflictError(
        code,
        (details.idempotencyState as "IN_FLIGHT" | "COMMITTED") ?? "IN_FLIGHT",
        message,
        { hint, receipt },
      );
    case "IDEMPOTENCY_REPLAY":
      return new GarditReplayError(String(details.originalReceiptId ?? "unknown"), message, {
        hint,
        receipt,
      });
    case "IDEMPOTENCY_AMBIGUOUS":
      return new AmbiguousStateError(String(details.idempotencyKey ?? "unknown"), message, {
        hint,
        receipt,
      });
    case "AUTH_INVALID_KEY":
    case "AUTH_INSUFFICIENT_SCOPE":
    case "AUTH_AGENT_MISMATCH":
      return new AuthError(code, message, { hint, details });
    case "STORE_UNAVAILABLE":
      return new StoreUnavailableError(message, undefined, hint);
    default:
      return new GarditError(code, message, { hint, details, receipt });
  }
}

function serializeIntent(intent: ActionIntent): Record<string, unknown> {
  const amt = validateMicroMoney(intent.amount, "intent.amount");
  return {
    action: intent.action,
    rail: intent.rail,
    amount: serializeMicroMoney(amt),
    ...(intent.recipient ? { recipient: intent.recipient } : {}),
    ...(intent.splits
      ? {
          splits: intent.splits.map((s) => ({
            recipient: s.recipient,
            amount: serializeMicroMoney(validateMicroMoney(s.amount, "split.amount")),
          })),
        }
      : {}),
    ...(intent.origin ? { origin: intent.origin } : {}),
    dimensions: intent.dimensions,
    ...(intent.idempotencyKey ? { idempotencyKey: intent.idempotencyKey } : {}),
    ...(intent.approvalId ? { approvalId: intent.approvalId } : {}),
    ...(intent.quotedAtMs !== undefined ? { quotedAtMs: intent.quotedAtMs } : {}),
    ...(intent.expiresAtMs !== undefined ? { expiresAtMs: intent.expiresAtMs } : {}),
    ...(intent.facts ? { facts: intent.facts } : {}),
  };
}

/**
 * Remote HTTP client implementing the exact same `GarditFirewall` interface as `createGardit()`.
 * Swap from embedded mode to the self-hosted `gardit-server` control plane in one line.
 */
export function createGarditClient(config: GarditClientConfig): GarditFirewall {
  const baseUrl = config.endpoint.replace(/\/+$/, "");
  const fetchFn = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? 10_000;
  const classifyError =
    config.classifyError ??
    ((err: unknown) =>
      err instanceof FactBindingError || err instanceof GarditError
        ? "deterministic_pre_effect"
        : "ambiguous");

  const receipts: GarditReceipt[] = [];

  async function postJson<T>(path: string, payload: Record<string, unknown>): Promise<{ status: number; data: T }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          throw new StoreUnavailableError(
            `Gardit control plane returned non-JSON HTTP ${res.status} from ${path}.`,
          );
        }
      }

      if (!res.ok || res.status === 202) {
        throw hydrateRemoteError(res.status, parsed as RemoteErrorPayload);
      }

      return { status: res.status, data: parsed as T };
    } catch (err) {
      if (err instanceof GarditError) throw err;
      throw new StoreUnavailableError(
        `Failed to reach Gardit control plane at ${baseUrl}${path} (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async function authorize(rawIntent: ActionIntent): Promise<AuthorizationHandle> {
    const serialized = serializeIntent(rawIntent);
    const { data } = await postJson<{
      reservationId: string;
      intentHash: string;
      intent: NormalizedActionIntent;
    }>("/v1/authorize", { intent: serialized });

    return {
      reservationId: data.reservationId,
      intentHash: data.intentHash,
      intent: data.intent,
      async settle(actual?: MicroMoney, externalRef?: string): Promise<GarditReceipt> {
        const res = await postJson<{ receipt: GarditReceipt }>("/v1/settle", {
          reservationId: data.reservationId,
          ...(actual ? { actualAmount: serializeMicroMoney(validateMicroMoney(actual, "actualAmount")) } : {}),
          ...(externalRef ? { externalRef } : {}),
        });
        receipts.push(res.data.receipt);
        return res.data.receipt;
      },
      async release(reason?: string): Promise<GarditReceipt> {
        const res = await postJson<{ receipt: GarditReceipt }>("/v1/release", {
          reservationId: data.reservationId,
          ...(reason ? { reason } : {}),
        });
        receipts.push(res.data.receipt);
        return res.data.receipt;
      },
      async markAmbiguous(reason?: string): Promise<GarditReceipt> {
        const res = await postJson<{ receipt: GarditReceipt }>("/v1/ambiguous", {
          reservationId: data.reservationId,
          ...(reason ? { reason } : {}),
        });
        receipts.push(res.data.receipt);
        return res.data.receipt;
      },
    };
  }

  function guard<TArgs, TResult>(
    action: string,
    opts: GuardOptions<TArgs, TResult>,
    fn: (args: TArgs) => Promise<TResult>,
  ): (args: TArgs) => Promise<TResult> {
    return async (args: TArgs): Promise<TResult> => {
      const extracted = await opts.extract(args);
      const handle = await authorize({
        ...extracted,
        action: extracted.action || action,
      });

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
      await postJson("/v1/reconcile", {
        idempotencyKey: req.idempotencyKey,
        resolution: req.resolution,
        ...(req.actualAmountMicro !== undefined
          ? { actualAmountMicro: req.actualAmountMicro.toString(10) }
          : {}),
        ...(req.receipt ? { receipt: req.receipt } : {}),
      });
    },
    getReceipts(): readonly GarditReceipt[] {
      return receipts;
    },
  };
}
