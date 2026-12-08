import type { GarditFirewall } from "../engine.js";
import type { ActionIntent } from "../fact-binding.js";
import { GarditError } from "../errors.js";

/** Duck-typed shapes matching `@anthropic-ai/claude-agent-sdk` (>=0.3.327) `PreToolUse` hook APIs. */
export interface ClaudePreToolUseHookInput {
  readonly hook_event_name: "PreToolUse";
  readonly session_id: string;
  readonly tool_name: string;
  readonly tool_input: Record<string, unknown>;
  readonly tool_use_id: string;
  readonly cwd?: string;
}

export interface ClaudeHookOutput {
  readonly continue?: boolean;
  readonly systemMessage?: string;
  readonly hookSpecificOutput?: {
    readonly hookEventName: "PreToolUse";
    readonly permissionDecision: "allow" | "deny" | "ask";
    readonly permissionDecisionReason?: string;
  };
}

export interface ClaudeHookMatcher {
  readonly matcher?: string;
  readonly timeout?: number;
  readonly onFailure: "block";
  readonly hooks: Array<
    (input: ClaudePreToolUseHookInput, toolUseId?: string, opts?: { signal: AbortSignal }) => Promise<ClaudeHookOutput>
  >;
}

export interface GarditClaudeHookOptions {
  /** Regex pattern matching tool names to guard (e.g. `"^(mcp__stripe__|refund_|payout_)"`). */
  readonly matcher?: string;
  /** Hook timeout in seconds. */
  readonly timeout?: number;
  /** Extract an ActionIntent from the Claude PreToolUse tool call. Return `null` to skip non-financial calls. */
  readonly extract: (input: ClaudePreToolUseHookInput) => ActionIntent | null | Promise<ActionIntent | null>;
}

export interface GarditClaudeHooksMap {
  readonly PreToolUse: ClaudeHookMatcher[];
}

function assertNoBigInt(value: unknown, path = "root"): void {
  if (typeof value === "bigint") {
    throw new Error(`gardit/claude: raw BigInt is forbidden in Claude Agent SDK hook payloads (${path})`);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoBigInt(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v !== "function") {
        assertNoBigInt(v, `${path}.${k}`);
      }
    }
  }
}

/**
 * Create a fail-closed `PreToolUse` hook configuration for `@anthropic-ai/claude-agent-sdk` (`0.3.327+`).
 *
 * Enforces:
 * - Array-shaped `PreToolUse` matcher list (required since SDK `0.3.327`).
 * - **`onFailure: "block"`** unconditionally (the SDK defaults to `"continue"` fail-open!).
 * - Zero raw `BigInt` values in any returned options or hook outputs.
 */
export function garditClaudeHook(
  firewall: GarditFirewall,
  opts: GarditClaudeHookOptions,
): GarditClaudeHooksMap {
  const hook = async (input: ClaudePreToolUseHookInput): Promise<ClaudeHookOutput> => {
    try {
      const intent = await opts.extract(input);
      if (!intent) {
        return {
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
          },
        };
      }

      const handle = await firewall.authorize({
        ...intent,
        idempotencyKey: intent.idempotencyKey ?? input.tool_use_id,
        dimensions: {
          agent: input.session_id,
          tool: input.tool_name,
          ...intent.dimensions,
        },
      });

      // Settle immediately upon PreToolUse authorization; if host crashes, lease/receipt captures intent.
      // Callers requiring post-tool settlement can use firewall.guard() inside their MCP tool handler.
      await handle.settle();

      const out: ClaudeHookOutput = {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          permissionDecisionReason: `gardit authorized (${handle.reservationId})`,
        },
      };
      assertNoBigInt(out);
      return out;
    } catch (err) {
      const reason =
        err instanceof GarditError
          ? `[${err.code}] ${err.message} Hint: ${err.hint}`
          : err instanceof Error
            ? err.message
            : "Blocked by gardit fail-closed hook";

      const denyOut: ClaudeHookOutput = {
        continue: false,
        systemMessage: `gardit blocked ${input.tool_name}: ${reason}`,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      };
      assertNoBigInt(denyOut);
      return denyOut;
    }
  };

  const matcherObj: ClaudeHookMatcher = {
    ...(opts.matcher ? { matcher: opts.matcher } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    onFailure: "block",
    hooks: [hook],
  };

  assertNoBigInt(matcherObj);
  return { PreToolUse: [matcherObj] };
}
