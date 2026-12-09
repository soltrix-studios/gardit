import { describe, expect, it } from "vitest";
import {
  computeIntentHash,
  FactBindingError,
  usd,
  validateAndBindIntent,
  type ActionIntent,
} from "../src/index.js";

function baseIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
  return {
    action: "x402:pay",
    rail: "x402",
    amount: usd("10.00"),
    recipient: "0xAbCdEf0123456789AbCdEf0123456789AbCdEf01",
    origin: "https://api.vendor.com/v1/paid",
    idempotencyKey: "idem_1",
    quotedAtMs: 1_000_000,
    expiresAtMs: 1_060_000,
    dimensions: { user: "alice" },
    facts: { sku: "pro-plan" },
    ...overrides,
  };
}

describe("11 deterministic fact-binding checks", () => {
  it("accepts a valid intent and normalizes EVM addresses + origins deterministically", () => {
    const res = validateAndBindIntent(baseIntent(), {
      perActionLimit: usd("25.00"),
      nowMs: 1_010_000,
      policy: {
        requireRecipient: true,
        allowedRecipients: ["0xabcdef0123456789abcdef0123456789abcdef01"],
        allowedCurrencies: ["USD"],
        allowedOrigins: ["https://api.vendor.com"],
        allowedRails: ["x402"],
        requireIdempotencyKey: true,
        maxQuoteAgeMs: 60_000,
      },
    });
    expect(res.intent.recipient).toBe("0xabcdef0123456789abcdef0123456789abcdef01");
    expect(res.intent.origin).toBe("https://api.vendor.com");
    expect(res.intentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(computeIntentHash(res.intent)).toBe(res.intentHash);
  });

  it("blocks zero or over-limit amounts (Checks 1 & 3)", () => {
    expect(() => validateAndBindIntent(baseIntent({ amount: usd("0") }))).toThrow(FactBindingError);
    expect(() =>
      validateAndBindIntent(baseIntent({ amount: usd("30.00") }), { perActionLimit: usd("25.00") }),
    ).toThrow(/30\.000000 USD exceeds perAction limit 25\.000000 USD/);
  });

  it("blocks disallowed currency (Check 2)", () => {
    expect(() =>
      validateAndBindIntent(baseIntent(), { policy: { allowedCurrencies: ["USDC"] } }),
    ).toThrow(FactBindingError);
  });

  it("blocks missing or substituted recipient (Check 4)", () => {
    expect(() =>
      validateAndBindIntent(baseIntent({ recipient: undefined }), {
        policy: { requireRecipient: true },
      }),
    ).toThrow(FactBindingError);

    expect(() =>
      validateAndBindIntent(baseIntent({ recipient: "0x9999999999999999999999999999999999999999" }), {
        policy: { allowedRecipients: ["0xabcdef0123456789abcdef0123456789abcdef01"] },
      }),
    ).toThrow(FactBindingError);
  });

  it("blocks split recipient hijack and split sum > total (Check 5)", () => {
    expect(() =>
      validateAndBindIntent(
        baseIntent({
          splits: [
            { recipient: "0xabcdef0123456789abcdef0123456789abcdef01", amount: usd("6.00") },
            { recipient: "0x1111111111111111111111111111111111111111", amount: usd("5.00") },
          ],
        }),
      ),
    ).toThrow(FactBindingError);

    expect(() =>
      validateAndBindIntent(
        baseIntent({
          splits: [{ recipient: "0x1111111111111111111111111111111111111111", amount: usd("2.00") }],
        }),
        { policy: { allowedRecipients: ["0xabcdef0123456789abcdef0123456789abcdef01"] } },
      ),
    ).toThrow(FactBindingError);
  });

  it("blocks stale quotes and expired challenges (Checks 6 & 7)", () => {
    expect(() =>
      validateAndBindIntent(baseIntent({ quotedAtMs: 1000 }), {
        nowMs: 100_000,
        policy: { maxQuoteAgeMs: 30_000 },
      }),
    ).toThrow(FactBindingError);

    expect(() =>
      validateAndBindIntent(baseIntent({ expiresAtMs: 90_000 }), { nowMs: 100_000 }),
    ).toThrow(FactBindingError);
  });

  it("blocks missing idempotency key, origin mismatch, and rail downgrade (Checks 8, 9, 10)", () => {
    expect(() =>
      validateAndBindIntent(baseIntent({ idempotencyKey: undefined }), {
        policy: { requireIdempotencyKey: true },
      }),
    ).toThrow(FactBindingError);

    expect(() =>
      validateAndBindIntent(baseIntent({ origin: "https://evil.com" }), {
        policy: { allowedOrigins: ["https://api.vendor.com"] },
      }),
    ).toThrow(FactBindingError);

    expect(() =>
      validateAndBindIntent(baseIntent({ rail: "legacy-http" }), {
        policy: { allowedRails: ["x402", "mppx"] },
      }),
    ).toThrow(FactBindingError);
  });
});
