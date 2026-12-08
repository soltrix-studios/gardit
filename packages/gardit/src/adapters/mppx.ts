import type { GarditFirewall } from "../engine.js";
import { FactBindingError } from "../errors.js";
import { amount, type CurrencyCode } from "../money.js";
import type { DimensionKey } from "../stores/types.js";

/** Duck-typed shapes matching `mppx@0.22.7/client`'s `Spend.Authorize` contract. */
export interface MppxSplitLike {
  readonly recipient: string;
  readonly amount: bigint;
}

export interface MppxRequirementLike {
  readonly protocol: "mpp" | "x402";
  readonly method: string;
  readonly intent: string;
  readonly network: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly recipient?: string;
  readonly splits?: readonly MppxSplitLike[];
  readonly currency?: string;
  readonly decimals?: number;
}

export interface MppxPlanLike {
  readonly requirement: MppxRequirementLike;
}

export interface MppxContextLike {
  readonly challenge?: {
    readonly id?: string;
    readonly expires?: string;
    readonly [k: string]: unknown;
  };
  readonly signal?: AbortSignal;
}

export interface MppxAuthorizationLike {
  commit(): void;
  release(): void;
}

export interface MppxAuthorizeOptions {
  readonly dimensions?: (plan: MppxPlanLike, ctx: MppxContextLike) => Partial<Record<DimensionKey, string>>;
  readonly resolveAsset?: (req: MppxRequirementLike) => { currency: CurrencyCode; decimals: number } | undefined;
  readonly idempotencyKey?: (plan: MppxPlanLike, ctx: MppxContextLike) => string | undefined;
  readonly onSettlementError?: (err: unknown) => void;
}

function defaultResolveMppxAsset(req: MppxRequirementLike): { currency: CurrencyCode; decimals: number } | undefined {
  if (req.currency && typeof req.decimals === "number") {
    return { currency: req.currency.toUpperCase(), decimals: req.decimals };
  }
  if (req.method === "stripe" || req.network === "stripe") {
    return { currency: (req.currency ?? "USD").toUpperCase(), decimals: req.decimals ?? 2 };
  }
  return undefined;
}

/**
 * Create a `Spend.Authorize` hook for `mppx/client` (`Mppx.create({ polyfill: false, authorize })`).
 *
 * IMPORTANT:
 * - Always pass `polyfill: false` to `Mppx.create(...)` unless you explicitly want `mppx`
 *   to overwrite `globalThis.fetch` for auto-402 payments.
 * - `mppx`'s `commit()` and `release()` callbacks return synchronous `void`; all async store
 *   calls are safely wrapped with `.catch(onSettlementError)` so unhandled rejections never crash Node,
 *   while mandatory `leaseTtlMs` ensures dropped callbacks self-heal.
 */
export function mppxAuthorize(
  firewall: GarditFirewall,
  opts: MppxAuthorizeOptions = {},
): (plan: MppxPlanLike, ctx: MppxContextLike) => Promise<MppxAuthorizationLike> {
  const onError =
    opts.onSettlementError ??
    ((err: unknown) => {
      console.error("[gardit/mppx] async settlement/release error:", err);
    });

  return async (plan: MppxPlanLike, ctx: MppxContextLike): Promise<MppxAuthorizationLike> => {
    const req = plan.requirement;
    const resolved = opts.resolveAsset?.(req) ?? defaultResolveMppxAsset(req);
    if (!resolved) {
      throw new FactBindingError(
        "CHECK_02_CURRENCY_ALLOWLIST",
        `Cannot determine currency/decimals for mppx requirement (method=${req.method}, asset=${req.asset}); pass opts.resolveAsset`,
      );
    }

    const totalMoney = amount(req.amount, {
      currency: resolved.currency,
      decimals: resolved.decimals,
    });

    const splits = req.splits?.map((s) => ({
      recipient: s.recipient,
      amount: amount(s.amount, { currency: resolved.currency, decimals: resolved.decimals }),
    }));

    let expiresAtMs: number | undefined;
    if (ctx.challenge?.expires && typeof ctx.challenge.expires === "string") {
      const parsed = Date.parse(ctx.challenge.expires);
      if (Number.isFinite(parsed)) {
        expiresAtMs = parsed;
      }
    }

    const dims = opts.dimensions ? opts.dimensions(plan, ctx) : {};
    const handle = await firewall.authorize({
      action: `mppx:${req.method}:${req.intent}`,
      rail: req.protocol === "x402" ? "x402" : "mppx",
      amount: totalMoney,
      recipient: req.recipient,
      splits,
      expiresAtMs,
      idempotencyKey: opts.idempotencyKey?.(plan, ctx) ?? ctx.challenge?.id,
      dimensions: {
        rail: req.protocol === "x402" ? "x402" : "mppx",
        ...(req.recipient ? { merchant: req.recipient } : {}),
        ...dims,
      },
      facts: {
        method: req.method,
        intent: req.intent,
        network: req.network,
        asset: req.asset,
        challengeId: ctx.challenge?.id,
      },
    });

    let done = false;
    return {
      commit(): void {
        if (done) return;
        done = true;
        void handle.settle(undefined, ctx.challenge?.id).catch(onError);
      },
      release(): void {
        if (done) return;
        done = true;
        void handle.release("mppx credential creation aborted/released").catch(onError);
      },
    };
  };
}
