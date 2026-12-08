import { describe, expect, it } from "vitest";
import {
  amount,
  assetUnits,
  formatMicroMoney,
  InvalidMoneyError,
  MAX_SAFE_REDIS_MICRO,
  serializeMicroMoney,
  usd,
  usdCents,
} from "../src/index.js";

describe("money micro-unit arithmetic", () => {
  it("parses decimal USD strings without floating-point drift", () => {
    expect(usd("19.99").microAmount).toBe(19_990_000n);
    expect(usd("0.0001").microAmount).toBe(100n);
    expect(usd("0.000001").microAmount).toBe(1n);
    expect(usd("100").microAmount).toBe(100_000_000n);
  });

  it("rounds UP (ceiling) when USD string has >6 decimal places", () => {
    expect(usd("0.0000001").microAmount).toBe(1n);
    expect(usd("1.0000009").microAmount).toBe(1_000_001n);
    expect(usd("1.000000000").microAmount).toBe(1_000_000n);
  });

  it("scales Stripe cents and 6-decimal USDC cleanly into micro-units", () => {
    expect(usdCents(5000).microAmount).toBe(50_000_000n);
    expect(amount(100n, { currency: "USDC", decimals: 6 }).microAmount).toBe(100n);
    expect(assetUnits(500, 2, "USD").microAmount).toBe(5_000_000n);
  });

  it("rounds UP (ceiling) on >6 decimals (e.g. 18-decimal EVM tokens) so dust never truncates to 0n", () => {
    expect(amount(1n, { currency: "ETH", decimals: 18 }).microAmount).toBe(1n);
    expect(amount(0n, { currency: "ETH", decimals: 18 }).microAmount).toBe(0n);
    expect(amount(1_000_000_000_001n, { currency: "ETH", decimals: 18 }).microAmount).toBe(2n);
  });

  it("rejects negative, NaN, Infinity, scientific notation, and Redis 53-bit overflows", () => {
    expect(() => usd("-1.00")).toThrow(InvalidMoneyError);
    expect(() => usd(Number.NaN)).toThrow(InvalidMoneyError);
    expect(() => usd(Number.POSITIVE_INFINITY)).toThrow(InvalidMoneyError);
    expect(() => usd("1e-7")).toThrow(InvalidMoneyError);
    expect(() => usd(1e-7)).toThrow(InvalidMoneyError);
    expect(() => usdCents(12.5)).toThrow(InvalidMoneyError);
    expect(() =>
      amount(MAX_SAFE_REDIS_MICRO + 1n, { currency: "USDC", decimals: 6 }),
    ).toThrow(InvalidMoneyError);
  });

  it("serializes amounts as base-10 strings so JSON.stringify never throws", () => {
    const m = usd("42.50");
    expect(formatMicroMoney(m)).toBe("42.500000");
    const serialized = serializeMicroMoney(m);
    expect(() => JSON.stringify(serialized)).not.toThrow();
    expect(serialized).toEqual({
      microAmount: "42500000",
      formatted: "42.500000",
      currency: "USD",
    });
  });
});
