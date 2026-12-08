import type { AuthorizationHandle, GarditFirewall } from "../engine.js";
import { FactBindingError } from "../errors.js";
import { amount, type CurrencyCode } from "../money.js";
import type { DimensionKey } from "../stores/types.js";

/** Duck-typed interface matching `@x402/core`'s `x402Client` hook registration methods. */
export interface X402PaymentRequirementsLike {
  readonly scheme?: string;
  readonly network: string;
  readonly asset: string;
  readonly amount?: string | number | bigint;
  readonly maxAmountRequired?: string | number | bigint;
  readonly payTo: string;
  readonly resource?: string;
  readonly extra?: Record<string, unknown>;
}

export interface X402CreationContextLike {
  readonly paymentRequired?: {
    readonly resource?: { readonly url?: string };
    readonly accepts?: readonly X402PaymentRequirementsLike[];
  };
  readonly selectedRequirements: X402PaymentRequirementsLike;
}

export interface X402FailureContextLike extends X402CreationContextLike {
  readonly error?: unknown;
}

export interface X402ClientHookable {
  onBeforePaymentCreation(
    hook: (ctx: X402CreationContextLike) => Promise<void | { abort: true; reason: string }> | void,
  ): unknown;
  onAfterPaymentCreation(hook: (ctx: X402CreationContextLike & { paymentPayload?: unknown }) => Promise<void> | void): unknown;
  onPaymentCreationFailure(hook: (ctx: X402FailureContextLike) => Promise<void> | void): unknown;
}

export interface X402AssetDecimalsResolver {
  (asset: string, network: string): { currency: CurrencyCode; decimals: number } | undefined;
}

export interface AttachX402GuardOptions {
  readonly dimensions?: (ctx: X402CreationContextLike) => Partial<Record<DimensionKey, string>>;
  readonly allowedPayTo?: readonly string[];
  readonly resolveAsset?: X402AssetDecimalsResolver;
  readonly idempotencyKey?: (ctx: X402CreationContextLike) => string | undefined;
  readonly onSettlementError?: (err: unknown) => void;
}

const DEFAULT_KNOWN_DECIMALS: Record<string, { currency: CurrencyCode; decimals: number }> = {
  // Base mainnet USDC
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": { currency: "USDC", decimals: 6 },
  // Base Sepolia USDC
  "0x036cbd53842c5426634e7929541ec2318f3dcf7e": { currency: "USDC", decimals: 6 },
  // Ethereum mainnet USDC
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": { currency: "USDC", decimals: 6 },
  // Solana mainnet USDC
  "epjfwdd5aufqssqem2qn1xzybapc8g4weggkzwytdt1v": { currency: "USDC", decimals: 6 },
};

function defaultResolveAsset(asset: string): { currency: CurrencyCode; decimals: number } | undefined {
  const key = asset.trim().toLowerCase();
  if (key === "usdc") return { currency: "USDC", decimals: 6 };
  if (key === "usd") return { currency: "USD", decimals: 2 };
  return DEFAULT_KNOWN_DECIMALS[key];
}

/**
 * Attach `gardit` pre-signing budget, recipient-binding, and replay guardrails
 * to an `@x402/core` / `@x402/fetch` `x402Client` instance.
 *
 * Trust boundary: stops agent prompt-injection, runaway spend loops, and `payTo`
 * redirection ahead of signing; does not replace hardware/MPC key custody.
 */
export function attachX402Guard(
  client: X402ClientHookable,
  firewall: GarditFirewall,
  opts: AttachX402GuardOptions = {},
): void {
  const pendingHandles = new WeakMap<object, AuthorizationHandle>();
  const allowedPayToSet = opts.allowedPayTo
    ? new Set(opts.allowedPayTo.map((p) => p.trim().toLowerCase()))
    : undefined;

  client.onBeforePaymentCreation(async (ctx) => {
    const req = ctx.selectedRequirements;
    if (!req) {
      throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "x402 selectedRequirements missing");
    }

    const payTo = req.payTo?.trim();
    if (!payTo) {
      throw new FactBindingError("CHECK_04_RECIPIENT_ALLOWLIST", "x402 payTo recipient is missing");
    }
    if (allowedPayToSet && !allowedPayToSet.has(payTo.toLowerCase())) {
      throw new FactBindingError(
        "CHECK_04_RECIPIENT_ALLOWLIST",
        `x402 payTo "${payTo}" is not in allowedPayTo`,
      );
    }

    const resolved = opts.resolveAsset?.(req.asset, req.network) ?? defaultResolveAsset(req.asset);
    if (!resolved) {
      throw new FactBindingError(
        "CHECK_02_CURRENCY_ALLOWLIST",
        `Unknown x402 asset "${req.asset}" on network "${req.network}"; configure opts.resolveAsset (fail-closed)`,
      );
    }

    const rawAtomic = req.amount ?? req.maxAmountRequired;
    if (rawAtomic === undefined) {
      throw new FactBindingError("CHECK_01_POSITIVE_BOUNDS", "x402 requirement missing amount");
    }

    const money = amount(rawAtomic, {
      currency: resolved.currency,
      decimals: resolved.decimals,
    });

    const resourceUrl = req.resource ?? ctx.paymentRequired?.resource?.url;
    let origin: string | undefined;
    if (resourceUrl) {
      try {
        origin = new URL(resourceUrl).origin;
      } catch {
        origin = undefined;
      }
    }

    const dims = opts.dimensions ? opts.dimensions(ctx) : {};
    const handle = await firewall.authorize({
      action: "x402:pay",
      rail: "x402",
      amount: money,
      recipient: payTo,
      origin,
      idempotencyKey: opts.idempotencyKey?.(ctx),
      dimensions: {
        rail: "x402",
        merchant: payTo.toLowerCase(),
        ...dims,
      },
      facts: {
        network: req.network,
        asset: req.asset,
        resource: resourceUrl,
        scheme: req.scheme,
      },
    });

    pendingHandles.set(ctx as object, handle);
  });

  client.onAfterPaymentCreation(async (ctx) => {
    const handle = pendingHandles.get(ctx as object);
    if (!handle) return;
    pendingHandles.delete(ctx as object);
    try {
      await handle.settle();
    } catch (err) {
      opts.onSettlementError?.(err);
    }
  });

  client.onPaymentCreationFailure(async (ctx) => {
    const handle = pendingHandles.get(ctx as object);
    if (!handle) return;
    pendingHandles.delete(ctx as object);
    try {
      // Failure happened inside payment creation (pre-broadcast), safe to release reservation
      const reason = ctx.error instanceof Error ? ctx.error.message : "x402 payment creation failed";
      await handle.release(reason);
    } catch (err) {
      opts.onSettlementError?.(err);
    }
  });
}
