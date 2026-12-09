export {
  createGardit,
  type ApprovalConfig,
  type ApprovalDecision,
  type AuthorizationHandle,
  type BucketLimitConfig,
  type ErrorClassification,
  type FinalizeReservationOptions,
  type GarditConfig,
  type GarditEngine,
  type GarditFirewall,
  type GuardOptions,
} from "./engine.js";

export { createGarditClient, type GarditClientConfig } from "./client.js";

export {
  amount,
  assertSafeMicroAmount,
  formatMicroMoney,
  InvalidMoneyError,
  MAX_SAFE_REDIS_MICRO,
  MICRO_DECIMALS,
  MICRO_SCALE,
  normalizeCurrency,
  serializeMicroMoney,
  usd,
  usdCents,
  validateMicroMoney,
  type CurrencyCode,
  type MicroMoney,
  type SerializedMicroMoney,
} from "./money.js";

import { amount, type CurrencyCode, type MicroMoney } from "./money.js";
/** Ergonomic alias for `amount(atomic, { currency, decimals })`. */
export function assetUnits(
  atomic: bigint | number | string,
  decimals: number,
  currency: CurrencyCode,
): MicroMoney {
  return amount(atomic, { currency, decimals });
}

export {
  computeIntentHash,
  normalizeOrigin,
  normalizeRecipient,
  validateAndBindIntent,
  type ActionIntent,
  type FactBindingPolicy,
  type NormalizedActionIntent,
  type SplitRecipient,
} from "./fact-binding.js";

export {
  buildSignedReceipt,
  canonicalJson,
  computeReceiptHash,
  GENESIS_PREV_HASH,
  redactValue,
  sha256Hex,
  signReceipt,
  verifyReceiptChain,
  type BuildReceiptInput,
  type GarditReceipt,
  type ReceiptChainVerificationResult,
  type ReceiptDecision,
} from "./receipts.js";

export {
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
  type GarditErrorCode,
  type GarditErrorOptions,
} from "./errors.js";

export { MemoryStore } from "./stores/memory.js";
export {
  getWindowBounds,
  type ApprovalRecord,
  type ApprovalStatus,
  type BucketConstraint,
  type BucketUsage,
  type CreateApprovalRequest,
  type DecideApprovalRequest,
  type DimensionKey,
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
} from "./stores/types.js";
