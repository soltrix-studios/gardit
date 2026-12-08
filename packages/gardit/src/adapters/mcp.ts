import type { GarditFirewall, GuardOptions } from "../engine.js";
import type { ActionIntent } from "../fact-binding.js";

/**
 * Wrap an `@modelcontextprotocol/server` v2.4 tool handler callback with `gardit` atomic
 * reserve -> execute -> settle/release guardrails.
 */
export function guardMcpTool<TArgs, TExtra, TResult>(
  firewall: GarditFirewall,
  action: string,
  opts: {
    readonly extract: (args: TArgs, extra: TExtra) => ActionIntent | Promise<ActionIntent>;
    readonly actualAmount?: (result: TResult, args: TArgs, extra: TExtra) => ActionIntent["amount"] | undefined;
    readonly externalRef?: (result: TResult, args: TArgs, extra: TExtra) => string | undefined;
  },
  handler: (args: TArgs, extra: TExtra) => Promise<TResult>,
): (args: TArgs, extra: TExtra) => Promise<TResult> {
  const guardOpts: GuardOptions<{ args: TArgs; extra: TExtra }, TResult> = {
    extract: ({ args, extra }) => opts.extract(args, extra),
    actualAmount: opts.actualAmount
      ? (res, { args, extra }) => opts.actualAmount!(res, args, extra)
      : undefined,
    externalRef: opts.externalRef
      ? (res, { args, extra }) => opts.externalRef!(res, args, extra)
      : undefined,
  };

  const wrapped = firewall.guard(action, guardOpts, ({ args, extra }) => handler(args, extra));
  return (args: TArgs, extra: TExtra) => wrapped({ args, extra });
}

export interface StripeToolLike {
  readonly name?: string;
  execute?: (args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
  call?: (args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>;
}

export interface WrapStripeToolsOptions {
  readonly extract: (
    toolName: string,
    args: Record<string, unknown>,
  ) => ActionIntent | null | Promise<ActionIntent | null>;
  /** Forward `intent.idempotencyKey` into Stripe tool args/options when true (default: true). */
  readonly forwardIdempotencyKey?: boolean;
}

/**
 * Wrap a map or array of Stripe Agent Toolkit / MCP tools, enforcing `gardit` spend/fact
 * policies and forwarding `idempotencyKey` down to Stripe tool invocations where supported.
 */
export function wrapStripeTools<T extends StripeToolLike>(
  tools: readonly T[],
  firewall: GarditFirewall,
  opts: WrapStripeToolsOptions,
): T[] {
  const forwardIdem = opts.forwardIdempotencyKey ?? true;

  return tools.map((tool, index) => {
    const toolName = tool.name ?? `stripe_tool_${index}`;
    const wrapCall = (
      fn: (args: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>,
    ) => {
      return async (args: Record<string, unknown>, options?: Record<string, unknown>) => {
        const intent = await opts.extract(toolName, args);
        if (!intent) {
          return fn(args, options);
        }

        const guarded = firewall.guard(
          `stripe:${toolName}`,
          { extract: () => intent },
          async (input: { args: Record<string, unknown>; options?: Record<string, unknown> }) => {
            if (forwardIdem && intent.idempotencyKey) {
              const nextArgs =
                "idempotencyKey" in input.args
                  ? input.args
                  : { ...input.args, idempotencyKey: intent.idempotencyKey };
              const nextOptions = { ...(input.options ?? {}), idempotencyKey: intent.idempotencyKey };
              return fn(nextArgs, nextOptions);
            }
            return fn(input.args, input.options);
          },
        );

        return guarded({ args, options });
      };
    };

    return {
      ...tool,
      ...(tool.execute ? { execute: wrapCall(tool.execute.bind(tool)) } : {}),
      ...(tool.call ? { call: wrapCall(tool.call.bind(tool)) } : {}),
    };
  });
}
