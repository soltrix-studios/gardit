/**
 * Exact integer micro-unit arithmetic (`10^-6` per whole unit).
 * - `1 USD = 1_000_000n` micro-units
 * - `1 cent = 10_000n` micro-units
 * - `1 USDC atomic unit (6 decimals) = 1n` micro-unit
 *
 * Bounded by IEEE-754 MAX_SAFE_INTEGER (`2^53 - 1`) so Redis Lua 5.1 double
 * arithmetic remains bit-exact up to ~$9,007,199,254.74 (~$9.0B).
 */
export const MICRO_DECIMALS = 6;
export const MICRO_SCALE = 1_000_000n;
export const MAX_SAFE_REDIS_MICRO = 9_007_199_254_740_991n;

export type CurrencyCode = "USD" | "USDC" | "EUR" | "GBP" | (string & {});

export interface MicroMoney {
  readonly microAmount: bigint;
  readonly currency: CurrencyCode;
}

export interface SerializedMicroMoney {
  readonly microAmount: string;
  readonly formatted: string;
  readonly currency: string;
}

export class InvalidMoneyError extends Error {
  readonly code = "INVALID_MONEY";
  readonly hint: string;

  constructor(
    message: string,
    hint = 'Use usd("12.50"), usdCents(1250), or amount(atomic, { currency, decimals }) with safe non-negative integers (max ~$9.0B).',
  ) {
    super(message);
    this.name = "InvalidMoneyError";
    this.hint = hint;
  }

  format(): string {
    return `[GARDIT:${this.code}] ${this.message}\n  Hint: ${this.hint}`;
  }

  toJSON(): { name: string; code: string; message: string; hint: string } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      hint: this.hint,
    };
  }
}

export function normalizeCurrency(currency: string): CurrencyCode {
  const normalized = currency.trim().toUpperCase();
  if (!normalized || !/^[A-Z0-9._-]{2,16}$/.test(normalized)) {
    throw new InvalidMoneyError(`Invalid currency code: "${currency}"`);
  }
  return normalized;
}

export function assertSafeMicroAmount(micro: bigint, context = "amount"): bigint {
  if (micro < 0n) {
    throw new InvalidMoneyError(`${context} must be non-negative (got ${micro.toString()})`);
  }
  if (micro > MAX_SAFE_REDIS_MICRO) {
    throw new InvalidMoneyError(
      `${context} (${micro.toString()} micro-units) exceeds safe Redis/Lua 53-bit integer limit (${MAX_SAFE_REDIS_MICRO.toString()})`,
    );
  }
  return micro;
}

/**
 * Parse a decimal string or number in whole currency units (e.g. `"50.00"`, `12.5`)
 * into micro-units (`10^-6`), rounding UP (ceiling) if >6 fractional digits exist
 * so sub-micro amounts like `"0.0000001"` never truncate to `0n`.
 */
function parseDecimalToMicro(value: string | number, currency: CurrencyCode): MicroMoney {
  let raw: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new InvalidMoneyError(`Monetary value must be finite (got ${String(value)})`);
    }
    if (value < 0) {
      throw new InvalidMoneyError(`Monetary value must be non-negative (got ${value})`);
    }
    raw = value.toString();
    if (/[eE]/.test(raw)) {
      throw new InvalidMoneyError(
        `Number "${raw}" uses scientific notation; pass a decimal string or amount() instead to prevent float precision loss`,
      );
    }
  } else if (typeof value === "string") {
    raw = value.trim();
    if (/[eE]/.test(raw)) {
      throw new InvalidMoneyError(`Scientific notation is not permitted in monetary string: "${value}"`);
    }
  } else {
    throw new InvalidMoneyError(`Expected string or number for monetary value`);
  }

  if (!/^\d+(\.\d+)?$/.test(raw)) {
    throw new InvalidMoneyError(`Invalid non-negative decimal monetary value: "${raw}"`);
  }

  const [wholePart = "0", fracPart = ""] = raw.split(".");
  const wholeMicro = BigInt(wholePart) * MICRO_SCALE;

  let fracMicro = 0n;
  if (fracPart.length <= MICRO_DECIMALS) {
    fracMicro = BigInt(fracPart.padEnd(MICRO_DECIMALS, "0"));
  } else {
    const head = fracPart.slice(0, MICRO_DECIMALS);
    const tail = fracPart.slice(MICRO_DECIMALS);
    fracMicro = BigInt(head);
    // Ceiling round UP if any non-zero digit exists beyond 6 decimal places
    if (/[1-9]/.test(tail)) {
      fracMicro += 1n;
    }
  }

  const microAmount = assertSafeMicroAmount(wholeMicro + fracMicro);
  return Object.freeze({ microAmount, currency: normalizeCurrency(currency) });
}

/** Construct USD MicroMoney from a whole-dollar string or finite non-scientific number. */
export function usd(dollars: string | number): MicroMoney {
  return parseDecimalToMicro(dollars, "USD");
}

/** Construct USD MicroMoney from exact integer cents (1 cent = 10_000n micro-units). */
export function usdCents(cents: number | bigint): MicroMoney {
  let c: bigint;
  if (typeof cents === "number") {
    if (!Number.isSafeInteger(cents)) {
      throw new InvalidMoneyError(`usdCents requires a safe integer (got ${String(cents)})`);
    }
    c = BigInt(cents);
  } else {
    c = cents;
  }
  const microAmount = assertSafeMicroAmount(c * 10_000n, "usdCents");
  return Object.freeze({ microAmount, currency: "USD" });
}

/**
 * Construct MicroMoney from atomic integer units of an arbitrary decimal precision.
 * - `decimals < 6`: multiplies by `10^(6 - decimals)` (e.g. Stripe cents `decimals: 2` -> `x 10_000n`).
 * - `decimals === 6`: `1:1` (e.g. USDC atomic units).
 * - `decimals > 6`: divides with CEILING rounding `(val + factor - 1n) / factor` so tiny positive
 *   amounts (e.g. 1 wei at 18 decimals) never truncate to `0n`.
 */
export function amount(
  atomic: bigint | number | string,
  opts: { currency: CurrencyCode; decimals: number },
): MicroMoney {
  if (!Number.isInteger(opts.decimals) || opts.decimals < 0 || opts.decimals > 36) {
    throw new InvalidMoneyError(`decimals must be an integer between 0 and 36 (got ${opts.decimals})`);
  }
  const currency = normalizeCurrency(opts.currency);

  let val: bigint;
  if (typeof atomic === "bigint") {
    val = atomic;
  } else if (typeof atomic === "number") {
    if (!Number.isSafeInteger(atomic)) {
      throw new InvalidMoneyError(`atomic number must be a safe integer (got ${String(atomic)})`);
    }
    val = BigInt(atomic);
  } else if (typeof atomic === "string") {
    const trimmed = atomic.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new InvalidMoneyError(`atomic string must be non-negative integer digits (got "${atomic}")`);
    }
    val = BigInt(trimmed);
  } else {
    throw new InvalidMoneyError(`Invalid atomic amount type`);
  }

  if (val < 0n) {
    throw new InvalidMoneyError(`atomic amount must be non-negative (got ${val.toString()})`);
  }

  let microAmount: bigint;
  if (opts.decimals === MICRO_DECIMALS) {
    microAmount = val;
  } else if (opts.decimals < MICRO_DECIMALS) {
    const factor = 10n ** BigInt(MICRO_DECIMALS - opts.decimals);
    microAmount = val * factor;
  } else {
    const factor = 10n ** BigInt(opts.decimals - MICRO_DECIMALS);
    microAmount = val === 0n ? 0n : (val + factor - 1n) / factor;
  }

  return Object.freeze({
    microAmount: assertSafeMicroAmount(microAmount, "amount"),
    currency,
  });
}

/** Validate an arbitrary MicroMoney object (defends against untrusted callers mutating or passing negative/unsafe values). */
export function validateMicroMoney(m: MicroMoney, label = "amount"): MicroMoney {
  if (!m || typeof m !== "object" || typeof m.microAmount !== "bigint" || typeof m.currency !== "string") {
    throw new InvalidMoneyError(`Invalid MicroMoney for ${label}`);
  }
  return Object.freeze({
    microAmount: assertSafeMicroAmount(m.microAmount, label),
    currency: normalizeCurrency(m.currency),
  });
}

/** Format MicroMoney into a fixed 6-decimal string (e.g. `"50.000000"`). */
export function formatMicroMoney(m: MicroMoney): string {
  const safe = assertSafeMicroAmount(m.microAmount);
  const whole = safe / MICRO_SCALE;
  const frac = (safe % MICRO_SCALE).toString().padStart(MICRO_DECIMALS, "0");
  return `${whole.toString()}.${frac}`;
}

/** Serialize MicroMoney into JSON-safe base-10 strings (zero raw BigInt). */
export function serializeMicroMoney(m: MicroMoney): SerializedMicroMoney {
  return {
    microAmount: m.microAmount.toString(10),
    formatted: formatMicroMoney(m),
    currency: normalizeCurrency(m.currency),
  };
}
