import { z } from "zod";

export const LifecycleHookEventSchema = z.enum(["pre_tool_call", "post_tool_call", "pre_ask_user"]);
export type LifecycleHookEvent = z.infer<typeof LifecycleHookEventSchema>;

export const LifecycleHookDecisionSchema = z.enum(["allow", "deny", "ask"]);
export type LifecycleHookDecision = z.infer<typeof LifecycleHookDecisionSchema>;

export const LifecycleHookResultSchema = z
  .object({
    decision: LifecycleHookDecisionSchema,
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type LifecycleHookResult = z.infer<typeof LifecycleHookResultSchema>;

export interface LifecycleHookContext {
  event: LifecycleHookEvent;
  toolName?: string;
  spaceId: string;
  botId: string;
  runId: string;
  args?: Record<string, unknown>;
}

export interface LifecycleHookHandler {
  id: string;
  event: LifecycleHookEvent;
  /** Exact tool name or `*` suffix prefix pattern (e.g. `mcp_*`). Omit to match all. */
  toolPattern?: string;
  /** Defaults to true so a broken or malformed gate denies rather than silently allowing. */
  failClosed?: boolean;
  timeoutMs?: number;
  run: (ctx: LifecycleHookContext, signal: AbortSignal) => Promise<unknown>;
}

export interface EvaluatedLifecycleHooks {
  decision: LifecycleHookDecision;
  decidedBy?: string;
  reason?: string;
}

const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

function matchesToolPattern(pattern: string | undefined, toolName: string | undefined): boolean {
  if (!pattern || pattern === "*") return true;
  if (!toolName) return false;
  if (pattern.endsWith("*")) {
    return toolName.startsWith(pattern.slice(0, -1));
  }
  return toolName === pattern;
}

async function runWithTimeout(
  hook: LifecycleHookHandler,
  ctx: LifecycleHookContext,
): Promise<unknown> {
  const timeoutMs = hook.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Hook "${hook.id}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([hook.run(ctx, controller.signal), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Evaluates matching lifecycle hooks in order for deterministic gating.
 * - First `deny` wins immediately.
 * - Any `ask` escalates over `allow` while continuing to check later hooks for `deny`.
 * - Malformed hook output or errors fail closed (`deny`) unless `failClosed: false`.
 */
export async function evaluateLifecycleHooks(
  hooks: readonly LifecycleHookHandler[],
  ctx: LifecycleHookContext,
): Promise<EvaluatedLifecycleHooks> {
  let pendingAsk: EvaluatedLifecycleHooks | undefined;

  for (const hook of hooks) {
    if (hook.event !== ctx.event) continue;
    if (!matchesToolPattern(hook.toolPattern, ctx.toolName)) continue;

    const failClosed = hook.failClosed !== false;
    try {
      const raw = await runWithTimeout(hook, ctx);
      const parsed = LifecycleHookResultSchema.safeParse(raw);
      if (!parsed.success) {
        if (failClosed) {
          return {
            decision: "deny",
            decidedBy: hook.id,
            reason: `Hook "${hook.id}" returned an invalid decision.`,
          };
        }
        continue;
      }
      if (parsed.data.decision === "deny") {
        return {
          decision: "deny",
          decidedBy: hook.id,
          reason: parsed.data.reason,
        };
      }
      if (parsed.data.decision === "ask" && !pendingAsk) {
        pendingAsk = {
          decision: "ask",
          decidedBy: hook.id,
          reason: parsed.data.reason,
        };
      }
    } catch (error) {
      if (failClosed) {
        return {
          decision: "deny",
          decidedBy: hook.id,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
  }

  return pendingAsk ?? { decision: "allow" };
}
