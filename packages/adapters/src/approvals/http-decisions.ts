import { randomUUID } from "node:crypto";
import type {
  AdapterContext,
  AgentUsage,
  DecisionProvider,
  DecisionProviderOptions,
  DecisionRequest,
  DecisionResult,
} from "@rakazo/adapter-kit";
import { DecisionProviderError } from "@rakazo/adapter-kit";
import { cancelResponseBody } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { estimateTextTokens, lowTextTokens } from "../runtime/context/context-selection.js";
import { readBodyCapped } from "../web/web-ssrf.js";
import { decisionInputCost, decisionModelSpec } from "./decision-specs.js";
import type { DecisionHost } from "./model-descriptor.js";
import { DECISION_HOSTS, isDecisionHost } from "./model-descriptor.js";

export type { DecisionHost };
export { DECISION_HOSTS, isDecisionHost };

const answerSchema = z.object({
  type: z.literal("choice"),
  choice: z.string(),
  confidence: z.number().min(0).max(1).optional(),
});
const responseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  answers: z.record(z.string(), z.unknown()),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
      cost: z.number().nonnegative().optional(),
    })
    .optional(),
});

const DECISION_HOST_ENDPOINTS: Record<DecisionHost, string> = {
  openrouter: "https://openrouter.ai/api/alpha/decisions",
  typesafe: "https://api.typesafe.ai/v1/systemone",
  "opencode-go": "https://opencode.ai/inference/go/systemone/v1/systemone",
  opencode: "https://opencode.ai/inference/systemone/v1/systemone",
};

/**
 * Normalizes a TypeSafe-compatible SystemOne base URL or full endpoint URL.
 * Requires `https:` (allowing `http:` only on loopback) and refuses embedded credentials.
 */
export function normalizeSystemOneEndpoint(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DecisionProviderError("invalid");
  }
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  if (parsed.username || parsed.password) throw new DecisionProviderError("invalid");
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new DecisionProviderError("invalid");
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/systemone")) {
    parsed.pathname = `${path}/systemone`;
  } else {
    parsed.pathname = path;
  }
  return parsed.toString();
}

export interface HttpDecisionProviderOptions extends DecisionProviderOptions {
  /** Optional override for TypeSafe-compatible SystemOne endpoints. */
  endpoint?: string;
}

/** Implementations of the same decision protocol; endpoint and auth never come from model output. */
export class HttpDecisionProvider implements DecisionProvider {
  private readonly endpoint: string;

  constructor(
    private readonly provider: DecisionHost,
    private readonly options: HttpDecisionProviderOptions,
  ) {
    if (!options.apiKey.trim()) throw new DecisionProviderError("authentication");
    // Only OpenRouter can restrict routing; a host that cannot is never sent the request.
    if (options.zeroDataRetention && provider !== "openrouter")
      throw new DecisionProviderError("invalid");
    this.endpoint = options.endpoint
      ? normalizeSystemOneEndpoint(options.endpoint)
      : DECISION_HOST_ENDPOINTS[this.provider];
  }

  async decide(request: DecisionRequest, context: AdapterContext): Promise<DecisionResult> {
    context.signal.throwIfAborted();
    // OpenRouter refuses the call when no endpoint for the model retains nothing.
    const body = JSON.stringify(
      this.options.zeroDataRetention ? { ...request, provider: { zdr: true } } : request,
    );
    const callId = randomUUID();
    const pricing = decisionModelSpec(this.provider, request.model);
    // Byte count plus a generous protocol allowance bounds tokenizer expansion.
    const inputTokensEstimate = Buffer.byteLength(body, "utf8") + 4096;
    const reservation = await this.options.callObserver?.beforeCall({
      callId,
      runId: context.runId,
      provider: this.provider,
      modelId: request.model,
      operationKind: "setup",
      inputTokensEstimate,
      maxOutputTokens: null,
      maxCostUsd: pricing ? decisionInputCost(pricing, inputTokensEstimate) : undefined,
    });
    let result: Pick<DecisionResult, "model" | "answers">;
    let usage: AgentUsage | null = null;
    const pricingSnapshot = pricing
      ? { input: pricing.inputUsdPerMillion, output: 0, source: pricing.pricingUrl }
      : null;
    let providerRequestId: string | null = null;
    // Deliberately low, for a sent request whose usage never arrives.
    const countedTokens = {
      inputTokens: lowTextTokens(body),
      outputTokens: 0,
    };
    let sent = false;
    try {
      context.signal.throwIfAborted();
      sent = true;
      const response = await (this.options.fetch ?? fetch)(this.endpoint, {
        method: "POST",
        redirect: "error",
        signal: context.signal,
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body,
      });
      providerRequestId = response.headers.get("x-request-id")?.trim() || null;
      if (!response.ok) {
        if (response.status >= 400 && response.status < 500)
          usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, usageSource: "provider-rejected" };
        cancelResponseBody(response);
        throw new DecisionProviderError(
          response.status === 401 || response.status === 403
            ? "authentication"
            : response.status === 422
              ? "invalid"
              : response.status === 429 || response.status === 529
                ? "busy"
                : "unavailable",
        );
      }
      const parsed = responseSchema.parse(
        JSON.parse(
          new TextDecoder().decode(await readBodyCapped(response, 64_000, context.signal)),
        ),
      );
      providerRequestId = parsed.id?.trim() || providerRequestId;
      usage = {
        inputTokens: parsed.usage?.input_tokens ?? null,
        outputTokens: parsed.usage?.output_tokens ?? null,
        costUsd: parsed.usage?.cost ?? null,
        costSource: parsed.usage?.cost === undefined ? null : "provider-reported",
        pricingSnapshot,
        ...(parsed.usage?.cost === undefined ? { countedTokens } : {}),
        providerRequestId,
        usageSource: "response",
        operationKind: "setup",
      };
      const answers: DecisionResult["answers"] = {};
      for (const [id, question] of Object.entries(request.questions)) {
        const answer = answerSchema.safeParse(parsed.answers[id]);
        if (!answer.success || !Object.hasOwn(question.criteria, answer.data.choice))
          throw new DecisionProviderError("invalid_response");
        answers[id] = answer.data;
      }
      result = { model: parsed.model ?? request.model, answers };
    } catch (error) {
      if (error instanceof DecisionProviderError) throw error;
      // Transport and validation errors can contain credentials or supplied state.
      throw new DecisionProviderError("unavailable");
    } finally {
      usage ??= sent
        ? {
            inputTokens: null,
            outputTokens: null,
            costUsd: null,
            usageSource: context.signal.aborted ? "aborted" : "unavailable",
            countedTokens: context.signal.aborted
              ? {
                  ...countedTokens,
                  ifStopped: { inputTokens: estimateTextTokens(body), outputTokens: 0 },
                }
              : countedTokens,
          }
        : null;
      if (usage) {
        const estimatedInput = usage.inputTokens ?? estimateTextTokens(body);
        usage = {
          ...usage,
          operationKind: "setup",
          costSource: usage.costSource ?? null,
          providerRequestId,
          pricingSnapshot: pricingSnapshot
            ? {
                ...pricingSnapshot,
                ...(usage.inputTokens == null ? { estimatedInputTokens: estimatedInput } : {}),
              }
            : null,
          pricingVersion: pricing?.pricingVersion ?? null,
          ...(usage.usageSource === "provider-rejected"
            ? { costSource: "provider-rejection" }
            : {}),
        };
      }
      try {
        // A body ID is the billing identity; retain the header only when no body ID arrived.
        if (providerRequestId && reservation) {
          const requestId = providerRequestId;
          await bestEffort(
            "record decision request identity",
            Promise.resolve().then(() =>
              this.options.callObserver?.onRequestId?.(reservation, requestId),
            ),
          );
        }
      } finally {
        if (reservation) {
          const priced = await this.options.callObserver?.afterCall(reservation, usage);
          if (priced) usage = priced;
        }
      }
      if (usage)
        await this.options.onUsage?.({
          type: "usage",
          ...usage,
          provider: this.provider,
          model: request.model,
          callId,
        });
    }
    return { ...result, usage: usage ?? undefined };
  }
}
