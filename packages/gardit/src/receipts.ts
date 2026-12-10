import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { IdempotencyState } from "./stores/types.js";
import { formatMicroMoney, type MicroMoney } from "./money.js";

export type ReceiptDecision =
  | "COMMITTED"
  | "RELEASED"
  | "AMBIGUOUS"
  | "DENIED_FACT_BINDING"
  | "DENIED_BUDGET"
  | "DENIED_VELOCITY"
  | "DENIED_KILL_SWITCH"
  | "DENIED_APPROVAL"
  | "DENIED_CONFLICT"
  | "DENIED_REPLAY"
  | "DENIED_AMBIGUOUS"
  | "APPROVAL_REQUIRED"
  | "ADMIN_MUTATION";

export interface GarditReceipt {
  readonly schemaVersion: "1.0";
  readonly receiptId: string;
  readonly timestampMs: number;
  readonly action: string;
  readonly rail: string;
  readonly decision: ReceiptDecision;
  readonly idempotencyState?: IdempotencyState;
  readonly idempotencyKey?: string;
  readonly intentHash: string;
  readonly recipient?: string;
  readonly currency: string;
  readonly requestedMicro?: string;
  readonly reservedMicro: string;
  readonly settledMicro: string;
  readonly formatted: string;
  readonly dimensions: Record<string, string>;
  readonly externalRef?: string;
  readonly reason?: string;
  readonly actorId?: string;
  readonly lateSettlement?: boolean;
  readonly redactedFacts?: Record<string, unknown>;
  readonly prevHash: string;
  readonly hash: string;
  readonly signature?: string;
  readonly publicKeyId?: string;
}

const SENSITIVE_KEY_RE =
  /secret|token|password|passwd|apikey|api_key|authorization|private_key|cookie|credential|mnemonic|seed/i;

const SENSITIVE_VALUE_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
];

function redactString(input: string): string {
  let out = input;
  for (const re of SENSITIVE_VALUE_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  return out;
}

/** Deeply redact sensitive keys, secret-like tokens, and convert any BigInt into base-10 strings. */
export function redactValue(val: unknown, depth = 0): unknown {
  if (depth > 16) return "[MAX_DEPTH]";
  if (val === null || val === undefined) return val;
  if (typeof val === "bigint") return val.toString(10);
  if (typeof val === "string") return redactString(val);
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactValue(item, depth + 1));
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

/** Canonical deterministic JSON serializer (sorted object keys, base-10 string BigInt). */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString(10));
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort();
    const parts = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
    );
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export const GENESIS_PREV_HASH = "0".repeat(64);

export interface BuildReceiptInput {
  receiptId: string;
  timestampMs: number;
  action: string;
  rail: string;
  decision: ReceiptDecision;
  idempotencyState?: IdempotencyState;
  idempotencyKey?: string;
  intentHash: string;
  recipient?: string;
  requested?: MicroMoney;
  reserved: MicroMoney;
  settled: MicroMoney;
  dimensions: Record<string, string>;
  externalRef?: string;
  reason?: string;
  actorId?: string;
  lateSettlement?: boolean;
  facts?: Record<string, unknown>;
  prevHash: string;
  signingKeyPem?: string;
}

export function computeReceiptHash(receiptWithoutHashOrSig: Omit<GarditReceipt, "hash" | "signature" | "publicKeyId">): string {
  return sha256Hex(canonicalJson(receiptWithoutHashOrSig));
}

export function buildSignedReceipt(input: BuildReceiptInput): GarditReceipt {
  const redactedFacts = input.facts
    ? (redactValue(input.facts) as Record<string, unknown>)
    : undefined;

  const base: Omit<GarditReceipt, "hash" | "signature" | "publicKeyId"> = {
    schemaVersion: "1.0",
    receiptId: input.receiptId,
    timestampMs: input.timestampMs,
    action: input.action,
    rail: input.rail,
    decision: input.decision,
    ...(input.idempotencyState ? { idempotencyState: input.idempotencyState } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    intentHash: input.intentHash,
    ...(input.recipient ? { recipient: input.recipient } : {}),
    currency: input.reserved.currency,
    ...(input.requested && input.requested.microAmount > 0n
      ? { requestedMicro: input.requested.microAmount.toString(10) }
      : {}),
    reservedMicro: input.reserved.microAmount.toString(10),
    settledMicro: input.settled.microAmount.toString(10),
    formatted: formatMicroMoney(input.settled.microAmount > 0n ? input.settled : input.reserved),
    dimensions: { ...input.dimensions },
    ...(input.externalRef ? { externalRef: input.externalRef } : {}),
    ...(input.reason ? { reason: redactString(input.reason) } : {}),
    ...(input.actorId ? { actorId: input.actorId } : {}),
    ...(input.lateSettlement ? { lateSettlement: true } : {}),
    ...(redactedFacts ? { redactedFacts } : {}),
    prevHash: input.prevHash,
  };

  const hash = computeReceiptHash(base);
  const receipt: GarditReceipt = {
    ...base,
    hash,
  };

  if (input.signingKeyPem) {
    return signReceipt(receipt, input.signingKeyPem);
  }
  return receipt;
}

export function signReceipt(receipt: GarditReceipt, privateKeyPem: string): GarditReceipt {
  const sig = cryptoSign(null, Buffer.from(receipt.hash, "utf8"), privateKeyPem).toString("base64url");
  const pubDer = createPublicKey(privateKeyPem).export({ type: "spki", format: "der" });
  const publicKeyId = sha256Hex(pubDer).slice(0, 16);
  return {
    ...receipt,
    signature: sig,
    publicKeyId,
  };
}

export interface ReceiptChainVerificationResult {
  readonly ok: boolean;
  readonly count: number;
  readonly verifiedSignatures: number;
  readonly error?: string;
  readonly failedIndex?: number;
}

export function verifyReceiptChain(
  receipts: readonly GarditReceipt[],
  publicKeyPem?: string,
): ReceiptChainVerificationResult {
  let expectedPrevHash = GENESIS_PREV_HASH;
  let verifiedSignatures = 0;

  for (let i = 0; i < receipts.length; i++) {
    const r = receipts[i]!;
    if (r.prevHash !== expectedPrevHash) {
      return {
        ok: false,
        count: receipts.length,
        verifiedSignatures,
        failedIndex: i,
        error: `Hash chain break at index ${i} (${r.receiptId}): expected prevHash=${expectedPrevHash}, got ${r.prevHash}`,
      };
    }

    const { hash, signature, publicKeyId, ...body } = r;
    void publicKeyId;
    const recomputed = computeReceiptHash(body);
    if (recomputed !== hash) {
      return {
        ok: false,
        count: receipts.length,
        verifiedSignatures,
        failedIndex: i,
        error: `Tampered receipt payload at index ${i} (${r.receiptId}): expected hash=${recomputed}, got ${hash}`,
      };
    }

    if (signature) {
      if (!publicKeyPem) {
        return {
          ok: false,
          count: receipts.length,
          verifiedSignatures,
          failedIndex: i,
          error: `Receipt at index ${i} (${r.receiptId}) is signed, but no --pubkey was supplied to verify signature`,
        };
      }
      const valid = cryptoVerify(
        null,
        Buffer.from(hash, "utf8"),
        publicKeyPem,
        Buffer.from(signature, "base64url"),
      );
      if (!valid) {
        return {
          ok: false,
          count: receipts.length,
          verifiedSignatures,
          failedIndex: i,
          error: `Invalid Ed25519 signature at index ${i} (${r.receiptId})`,
        };
      }
      verifiedSignatures += 1;
    } else if (publicKeyPem) {
      return {
        ok: false,
        count: receipts.length,
        verifiedSignatures,
        failedIndex: i,
        error: `Receipt at index ${i} (${r.receiptId}) is missing signature expected by --pubkey`,
      };
    }

    expectedPrevHash = hash;
  }

  return {
    ok: true,
    count: receipts.length,
    verifiedSignatures,
  };
}
