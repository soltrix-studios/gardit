import { FactBindingError } from "./errors.js";
import {
  assertSafeMicroAmount,
  formatMicroMoney,
  normalizeCurrency,
  validateMicroMoney,
  type CurrencyCode,
  type MicroMoney,
} from "./money.js";
import { canonicalJson, sha256Hex } from "./receipts.js";
import type { DimensionKey } from "./stores/types.js";

export interface SplitRecipient {
  readonly recipient: string;
  readonly amount: MicroMoney;
}

export interface ActionIntent {
  readonly action: string;
  readonly rail: string;
  readonly amount: MicroMoney;
  readonly recipient?: string;
  readonly splits?: readonly SplitRecipient[];
  readonly origin?: string;
  readonly dimensions: Partial<Record<DimensionKey, string>>;
  readonly idempotencyKey?: string;
  readonly approvalId?: string;
  readonly quotedAtMs?: number;
  readonly expiresAtMs?: number;
  readonly facts?: Record<string, unknown>;
}

export interface FactBindingPolicy {
  readonly allowZeroAmount?: boolean;
  readonly requireRecipient?: boolean;
  readonly allowedRecipients?:
    | readonly string[]
    | ((recipient: string, intent: NormalizedActionIntent) => boolean);
  readonly allowedCurrencies?: readonly CurrencyCode[];
  readonly allowedOrigins?: readonly string[];
  readonly allowedRails?: readonly string[];
  readonly maxQuoteAgeMs?: number;
  readonly maxClockSkewMs?: number;
  readonly requireIdempotencyKey?: boolean;
  readonly idempotencyTtlMs?: number;
  readonly reservationLeaseTtlMs?: number;
}

export interface NormalizedActionIntent {
  readonly action: string;
  readonly rail: string;
  readonly amount: MicroMoney;
  readonly recipient?: string;
  readonly splits?: readonly SplitRecipient[];
  readonly origin?: string;
  readonly dimensions: Record<string, string>;
  readonly idempotencyKey?: string;
  readonly approvalId?: string;
  readonly quotedAtMs?: number;
  readonly expiresAtMs?: number;
  readonly facts?: Record<string, unknown>;
}

/** Normalize recipient identifiers deterministically (canonical lowercase for 0x EVM hex). */
export function normalizeRecipient(raw: string): string {
  const trimmed = raw.trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim();
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, "");
  }
}

/**
 * Compute canonical SHA-256 intent hash over normalized, immutable payment/action facts.
 * Note: intentionally excludes volatile timestamps if not part of intent facts so identical retries
 * produce identical intentHash values for idempotency conflict detection.
 */
export function computeIntentHash(intent: NormalizedActionIntent): string {
  const preimage = {
    action: intent.action,
    rail: intent.rail,
    currency: intent.amount.currency,
    microAmount: intent.amount.microAmount.toString(10),
    recipient: intent.recipient ?? null,
    splits:
      intent.splits?.map((s) => ({
        recipient: s.recipient,
        currency: s.amount.currency,
        microAmount: s.amount.microAmount.toString(10),
      })) ?? null,
    origin: intent.origin ?? null,
    dimensions: intent.dimensions,
    facts: intent.facts ?? null,
  };
  return sha256Hex(canonicalJson(preimage));
}

function isRecipientAllowed(
  recipient: string,
  allowlist: NonNullable<FactBindingPolicy["allowedRecipients"]>,
  intent: NormalizedActionIntent,
): boolean {
  if (typeof allowlist === "function") {
    return Boolean(allowlist(recipient, intent));
  }
  const normalizedSet = new Set(allowlist.map(normalizeRecipient));
  return normalizedSet.has(normalizeRecipient(recipient));
}

/**
 * Gardit's 11 Deterministic Fact-Binding Checks
 * (inspired by *SoK: Trust Boundaries Between Agent Commerce Protocols and Crypto Wallets*, arXiv:2612.03456v1).
 *
 * Returns a deeply frozen NormalizedActionIntent + canonical `intentHash`.
 */
export function validateAndBindIntent(
  rawIntent: ActionIntent,
  opts: {
    perActionLimit?: MicroMoney;
    policy?: FactBindingPolicy;
    nowMs?: number;
  } = {},
): { intent: NormalizedActionIntent; intentHash: string } {
  const nowMs = opts.nowMs ?? Date.now();
  const policy = opts.policy ?? {};

  // Check 1: Positive / safe non-negative finite bounds
  if (!rawIntent || typeof rawIntent !== "object") {
    throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "Intent must be a non-null object");
  }
  const action = rawIntent.action?.trim();
  const rail = rawIntent.rail?.trim().toLowerCase();
  if (!action) {
    throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "Intent action must be non-empty");
  }
  if (!rail) {
    throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "Intent rail must be non-empty");
  }

  let validatedAmount: MicroMoney;
  try {
    validatedAmount = validateMicroMoney(rawIntent.amount, "intent.amount");
    assertSafeMicroAmount(validatedAmount.microAmount, "intent.amount");
  } catch (err) {
    throw new FactBindingError(
      "CHECK_01_POSITIVE_BOUNDS",
      err instanceof Error ? err.message : "Invalid monetary amount",
    );
  }
  if (!policy.allowZeroAmount && validatedAmount.microAmount <= 0n) {
    throw new FactBindingError(
      "CHECK_01_POSITIVE_BOUNDS",
      `Amount must be > 0 micro-units (got ${validatedAmount.microAmount.toString(10)})`,
    );
  }

  // Check 2: Currency / asset allowlist
  if (policy.allowedCurrencies && policy.allowedCurrencies.length > 0) {
    const allowed = new Set(policy.allowedCurrencies.map(normalizeCurrency));
    if (!allowed.has(validatedAmount.currency)) {
      throw new FactBindingError(
        "CHECK_02_CURRENCY_ALLOWLIST",
        `Currency "${validatedAmount.currency}" is not in allowedCurrencies [${Array.from(allowed).join(", ")}]`,
      );
    }
  }

  // Check 3: Per-action hard ceiling
  if (opts.perActionLimit) {
    const limit = validateMicroMoney(opts.perActionLimit, "limits.perAction");
    if (limit.currency !== validatedAmount.currency) {
      throw new FactBindingError(
        "CHECK_03_PER_ACTION_CEILING",
        `Currency mismatch against perAction limit (${validatedAmount.currency} vs ${limit.currency})`,
      );
    }
    if (validatedAmount.microAmount > limit.microAmount) {
      throw new FactBindingError(
        "CHECK_03_PER_ACTION_CEILING",
        `Amount ${formatMicroMoney(validatedAmount)} ${validatedAmount.currency} exceeds perAction limit ${formatMicroMoney(limit)} ${limit.currency}`,
      );
    }
  }

  // Normalize dimensions & recipient for subsequent checks
  const dimensions: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawIntent.dimensions ?? {})) {
    if (typeof v === "string" && v.trim().length > 0) {
      dimensions[k] = v.trim();
    }
  }
  dimensions.global = dimensions.global ?? "global";

  const recipient =
    rawIntent.recipient !== undefined && rawIntent.recipient.trim().length > 0
      ? normalizeRecipient(rawIntent.recipient)
      : undefined;

  const origin =
    rawIntent.origin !== undefined && rawIntent.origin.trim().length > 0
      ? normalizeOrigin(rawIntent.origin)
      : undefined;

  const normalizedSplits: SplitRecipient[] | undefined = rawIntent.splits
    ? rawIntent.splits.map((s, idx) => ({
        recipient: normalizeRecipient(s.recipient ?? ""),
        amount: validateMicroMoney(s.amount, `splits[${idx}].amount`),
      }))
    : undefined;

  const normalized: NormalizedActionIntent = {
    action,
    rail,
    amount: validatedAmount,
    ...(recipient !== undefined ? { recipient } : {}),
    ...(normalizedSplits !== undefined ? { splits: Object.freeze(normalizedSplits) } : {}),
    ...(origin !== undefined ? { origin } : {}),
    dimensions: Object.freeze(dimensions),
    ...(rawIntent.idempotencyKey?.trim() ? { idempotencyKey: rawIntent.idempotencyKey.trim() } : {}),
    ...(rawIntent.approvalId?.trim() ? { approvalId: rawIntent.approvalId.trim() } : {}),
    ...(rawIntent.quotedAtMs !== undefined ? { quotedAtMs: rawIntent.quotedAtMs } : {}),
    ...(rawIntent.expiresAtMs !== undefined ? { expiresAtMs: rawIntent.expiresAtMs } : {}),
    ...(rawIntent.facts ? { facts: structuredClone(rawIntent.facts) } : {}),
  };

  // Check 4: Recipient presence & deterministic normalized allowlist
  if (policy.requireRecipient && !normalized.recipient) {
    throw new FactBindingError(
      "CHECK_04_RECIPIENT_ALLOWLIST",
      "Recipient/payee is required by factBinding.requireRecipient",
    );
  }
  if (policy.allowedRecipients && normalized.recipient) {
    if (!isRecipientAllowed(normalized.recipient, policy.allowedRecipients, normalized)) {
      throw new FactBindingError(
        "CHECK_04_RECIPIENT_ALLOWLIST",
        `Recipient "${normalized.recipient}" is not authorized by allowedRecipients`,
      );
    }
  }

  // Check 5: Splits integrity (positive amounts, matching currency, allowed recipient, sum <= total)
  if (normalized.splits && normalized.splits.length > 0) {
    let splitSum = 0n;
    for (let i = 0; i < normalized.splits.length; i++) {
      const split = normalized.splits[i]!;
      if (!split.recipient) {
        throw new FactBindingError(
          "CHECK_05_SPLITS_INTEGRITY",
          `splits[${i}].recipient must be non-empty`,
        );
      }
      if (split.amount.currency !== validatedAmount.currency) {
        throw new FactBindingError(
          "CHECK_05_SPLITS_INTEGRITY",
          `splits[${i}] currency "${split.amount.currency}" does not match primary currency "${validatedAmount.currency}"`,
        );
      }
      if (split.amount.microAmount <= 0n) {
        throw new FactBindingError(
          "CHECK_05_SPLITS_INTEGRITY",
          `splits[${i}] amount must be > 0`,
        );
      }
      if (
        policy.allowedRecipients &&
        !isRecipientAllowed(split.recipient, policy.allowedRecipients, normalized)
      ) {
        throw new FactBindingError(
          "CHECK_05_SPLITS_INTEGRITY",
          `Split recipient "${split.recipient}" is not authorized by allowedRecipients`,
        );
      }
      splitSum += split.amount.microAmount;
    }
    if (splitSum > validatedAmount.microAmount) {
      throw new FactBindingError(
        "CHECK_05_SPLITS_INTEGRITY",
        `Sum of splits (${splitSum.toString(10)}) exceeds total intent amount (${validatedAmount.microAmount.toString(10)})`,
      );
    }
  }

  // Check 6: Quote freshness
  const maxQuoteAgeMs = policy.maxQuoteAgeMs ?? 60_000;
  const maxClockSkewMs = policy.maxClockSkewMs ?? 5_000;
  if (normalized.quotedAtMs !== undefined) {
    if (!Number.isFinite(normalized.quotedAtMs)) {
      throw new FactBindingError("CHECK_06_QUOTE_FRESHNESS", "quotedAtMs must be finite");
    }
    if (normalized.quotedAtMs - nowMs > maxClockSkewMs) {
      throw new FactBindingError(
        "CHECK_06_QUOTE_FRESHNESS",
        `Quote timestamp (${normalized.quotedAtMs}) is too far in the future`,
      );
    }
    if (nowMs - normalized.quotedAtMs > maxQuoteAgeMs) {
      throw new FactBindingError(
        "CHECK_06_QUOTE_FRESHNESS",
        `Quote is stale (${nowMs - normalized.quotedAtMs}ms old > maxQuoteAgeMs ${maxQuoteAgeMs}ms)`,
      );
    }
  }

  // Check 7: Challenge / quote expiry
  if (normalized.expiresAtMs !== undefined) {
    if (!Number.isFinite(normalized.expiresAtMs)) {
      throw new FactBindingError("CHECK_07_CHALLENGE_EXPIRY", "expiresAtMs must be finite");
    }
    if (normalized.expiresAtMs <= nowMs) {
      throw new FactBindingError(
        "CHECK_07_CHALLENGE_EXPIRY",
        `Challenge/quote expired at ${normalized.expiresAtMs} (now=${nowMs})`,
      );
    }
  }

  // Check 8: Idempotency key enforcement
  if (policy.requireIdempotencyKey && !normalized.idempotencyKey) {
    throw new FactBindingError(
      "CHECK_08_IDEMPOTENCY_REQUIRED",
      "idempotencyKey is required by factBinding.requireIdempotencyKey",
    );
  }

  // Check 9: Origin / domain pinning
  if (policy.allowedOrigins && policy.allowedOrigins.length > 0) {
    if (!normalized.origin) {
      throw new FactBindingError(
        "CHECK_09_ORIGIN_PINNING",
        "origin is required when factBinding.allowedOrigins is configured",
      );
    }
    const allowedOriginSet = new Set(policy.allowedOrigins.map(normalizeOrigin));
    if (!allowedOriginSet.has(normalized.origin)) {
      throw new FactBindingError(
        "CHECK_09_ORIGIN_PINNING",
        `Origin "${normalized.origin}" is not in allowedOrigins`,
      );
    }
  }

  // Check 10: No rail / protocol downgrade
  if (policy.allowedRails && policy.allowedRails.length > 0) {
    const allowedRailSet = new Set(policy.allowedRails.map((r) => r.trim().toLowerCase()));
    if (!allowedRailSet.has(normalized.rail)) {
      throw new FactBindingError(
        "CHECK_10_RAIL_POLICY",
        `Rail "${normalized.rail}" is not permitted (allowed: [${Array.from(allowedRailSet).join(", ")}])`,
      );
    }
  }

  // Check 11: Pre-execution immutability snapshot + canonical SHA-256 intentHash
  const frozenIntent = Object.freeze(normalized);
  const intentHash = computeIntentHash(frozenIntent);

  return { intent: frozenIntent, intentHash };
}
