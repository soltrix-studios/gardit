import type { GarditFirewall } from "../engine.js";
import { ApprovalRequiredError, GarditError } from "../errors.js";
import type { ActionIntent } from "../fact-binding.js";

/**
 * Duck-typed tool-level input guardrail matching `@openai/agents` (`>=0.17.1`).
 * Always attach at the **tool** level (never agent-level input guardrails, which are
 * skipped on downstream agent handoffs).
 */
export interface OpenAiToolGuardrailInput {
  readonly context?: Record<string, unknown>;
  readonly toolName: string;
  readonly toolArguments: string | Record<string, unknown>;
  readonly toolCallId?: string;
}

export interface OpenAiToolGuardrailOutput {
  readonly tripwireTriggered: boolean;
  readonly behavior?: "reject_content" | "throw_exception" | "allow";
  readonly outputInfo: Record<string, unknown>;
}

export interface OpenAiToolGuardrail {
  readonly name: string;
  execute(input: OpenAiToolGuardrailInput): Promise<OpenAiToolGuardrailOutput>;
}

export interface GarditOpenAiGuardrailOptions {
  readonly name?: string;
  /** Return `null` to skip non-financial tools. */
  readonly extract: (
    toolName: string,
    parsedArgs: Record<string, unknown>,
    input: OpenAiToolGuardrailInput,
  ) => ActionIntent | null | Promise<ActionIntent | null>;
}

function parseToolArgs(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : { value: parsed };
    } catch {
      return { raw };
    }
  }
  return raw ?? {};
}

/**
 * Create a tool-level input guardrail for `@openai/agents`.
 * Surfaces `ApprovalRequiredError` cleanly with `needsApproval: true` metadata
 * so callers can pause execution via `@openai/agents` `RunState` / `needsApproval`.
 */
export function garditOpenAiGuardrail(
  firewall: GarditFirewall,
  opts: GarditOpenAiGuardrailOptions,
): OpenAiToolGuardrail {
  return {
    name: opts.name ?? "gardit-tool-spend-guardrail",
    async execute(input: OpenAiToolGuardrailInput): Promise<OpenAiToolGuardrailOutput> {
      const parsedArgs = parseToolArgs(input.toolArguments);
      try {
        const intent = await opts.extract(input.toolName, parsedArgs, input);
        if (!intent) {
          return {
            tripwireTriggered: false,
            behavior: "allow",
            outputInfo: { skipped: true, toolName: input.toolName },
          };
        }

        const handle = await firewall.authorize({
          ...intent,
          idempotencyKey: intent.idempotencyKey ?? input.toolCallId,
          dimensions: {
            tool: input.toolName,
            ...intent.dimensions,
          },
        });
        await handle.settle();

        return {
          tripwireTriggered: false,
          behavior: "allow",
          outputInfo: {
            authorized: true,
            reservationId: handle.reservationId,
            intentHash: handle.intentHash,
          },
        };
      } catch (err) {
        if (err instanceof ApprovalRequiredError) {
          return {
            tripwireTriggered: true,
            behavior: "reject_content",
            outputInfo: {
              needsApproval: true,
              code: err.code,
              approvalId: err.approvalId,
              intentHash: err.intentHash,
              challengeId: err.challengeId,
              amountMicro: err.amountMicro,
              amountFormatted: err.amountFormatted,
              currency: err.currency,
              expiresAtIso: err.expiresAtIso,
              message: err.message,
              hint: err.hint,
            },
          };
        }

        const info =
          err instanceof GarditError
            ? err.toJSON()
            : {
                code: "INTERNAL_GUARD_ERROR",
                message: err instanceof Error ? err.message : String(err),
              };

        return {
          tripwireTriggered: true,
          behavior: "reject_content",
          outputInfo: info,
        };
      }
    },
  };
}
