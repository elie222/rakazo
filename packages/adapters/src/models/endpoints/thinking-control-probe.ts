import type { ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import type { ModelThinkingControl } from "@rakazo/contracts";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import { anySignal, deadlineSignal } from "@rakazo/core";
import { withChatCompletionsCompatibility } from "../../runtime/chat-completions-compat.js";
import { resolveRuntimeModel } from "../../runtime/pi/pi-runtime-models.js";
import { MODEL_CONNECT_CHECK_CONTEXT } from "../model-connect-check.prompt.js";
import type { StoredModelSecret } from "../model-secret.js";
import type { ListedModelDetails } from "./listed-model-details.js";

/** How long one save may spend checking models; the rest are checked on a later save. */
const SAVE_BUDGET_MS = 90_000;

/** A cold local server loads the model on the first request, so each step gets a generous wait. */
const STEP_TIMEOUT_MS = 30_000;

/** Enough for first content; the request stops there. */
const STEP_MAX_TOKENS = 64;

/** No tools: a tool call first would say nothing about thinking. */
const { tools: _tools, ...PROBE_CONTEXT } = MODEL_CONNECT_CHECK_CONTEXT;

/** What one step saw: thinking first, an answer first, a refused request, or no answer in time. */
type Step = "thinks" | "plain" | "refused" | "unknown";

/** The switches a server may obey to stop thinking, tried in this order after the standard one. */
const SWITCHES: readonly ModelThinkingControl[] = ["enable-thinking", "chat-template"];

type ThinkingProbeModel = Pick<
  AgentRunModel,
  "id" | "baseUrl" | "apiKey" | "headers" | "allowPrivateEndpoint" | "apiProtocol"
>;

/**
 * Find out whether a compatible Chat Completions model thinks, and which request field turns
 * its thinking off: standard `reasoning_effort`, a top-level `enable_thinking`, or the chat
 * template's `enable_thinking`. Each step is one tiny request that stops at the first content.
 * A step the server refuses (Halogen refuses the effort `none`) counts as not working.
 * Undefined when a step got no answer, so the model keeps what it had.
 */
export async function detectThinkingControl(
  model: ThinkingProbeModel,
  options: { fetch?: typeof globalThis.fetch; signal?: AbortSignal } = {},
): Promise<Pick<ListedModelDetails, "reasoning" | "thinkingControl"> | undefined> {
  const on = await step(model, "reasoning-effort", "medium", options);
  // The control is kept even for a model that does not think: it records that it was checked.
  if (on === "plain") return { reasoning: false, thinkingControl: "reasoning-effort" };
  if (on !== "thinks") return undefined;
  for (const control of ["reasoning-effort", ...SWITCHES] as const) {
    const off = await step(model, control, undefined, options);
    if (off === "plain") return { reasoning: true, thinkingControl: control };
    if (off === "unknown") return undefined;
  }
  // Nothing stops it: today's standard field, which at least grades how hard it thinks.
  return { reasoning: true, thinkingControl: "reasoning-effort" };
}

async function step(
  config: ThinkingProbeModel,
  thinkingControl: ModelThinkingControl,
  level: ThinkingLevel | undefined,
  options: { fetch?: typeof globalThis.fetch; signal?: AbortSignal },
): Promise<Step> {
  const { models, model, apiKey } = resolveRuntimeModel({
    ...config,
    provider: OPENAI_COMPATIBLE_PROVIDER_ID,
    reasoning: true,
    thinkingControl,
  });
  if (model?.api !== "openai-completions") return "unknown";
  const answered = new AbortController();
  const signal = deadlineSignal(
    STEP_TIMEOUT_MS,
    options.signal ? anySignal([answered.signal, options.signal]) : answered.signal,
  );
  const stream = models.streamSimple(
    model,
    PROBE_CONTEXT,
    withChatCompletionsCompatibility(model, {
      apiKey,
      signal,
      maxRetries: 0,
      maxTokens: STEP_MAX_TOKENS,
      reasoning: level,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
  );
  for await (const event of stream) {
    // Content, not the start of a block: a template can wrap its answer in an empty thought.
    const thought = event.type === "thinking_delta" && event.delta.trim() !== "";
    if (thought || (event.type === "text_delta" && event.delta.trim() !== "")) {
      answered.abort();
      return thought ? "thinks" : "plain";
    }
    if (event.type === "error") break;
  }
  options.signal?.throwIfAborted();
  const result = await stream.result();
  // Out of tokens with nothing shown: it may have spent them thinking where the stream hid it.
  if (result.stopReason === "aborted" || result.stopReason === "length") return "unknown";
  // An answer that ended before any text or thinking still came back without thinking.
  return result.stopReason === "error" ? "refused" : "plain";
}

type CompatibleSecret = Extract<StoredModelSecret, { kind: "openai_compatible" }>;

/**
 * The connection's listed details with each enabled Chat Completions model's thinking checked.
 * A model already checked on the same endpoint keeps its answer. The rest are checked one at
 * a time, `first` first, since a local server loads each model it is asked about; those the
 * save's budget does not reach keep today's behaviour until a later save.
 */
export async function withCheckedThinking(
  secret: CompatibleSecret,
  previous: StoredModelSecret | undefined,
  first: string | undefined,
  options: {
    fetch?: typeof globalThis.fetch;
    signal?: AbortSignal;
    /** The saver's own authorization for private endpoints. */
    allowPrivateEndpoint?: boolean;
  } = {},
): Promise<Record<string, ListedModelDetails> | undefined> {
  if ((secret.apiProtocol ?? "chat-completions") !== "chat-completions") return secret.listedModels;
  const checked =
    previous?.kind === "openai_compatible" && previous.baseUrl === secret.baseUrl
      ? previous.listedModels
      : undefined;
  const listed: Record<string, ListedModelDetails> = { ...secret.listedModels };
  const unchecked: string[] = [];
  for (const id of secret.enabledModelIds ?? []) {
    const known = checked?.[id];
    if (known?.thinkingControl) {
      listed[id] = {
        ...listed[id],
        reasoning: known.reasoning,
        thinkingControl: known.thinkingControl,
      };
    } else if (id === first) unchecked.unshift(id);
    else unchecked.push(id);
  }
  const signal = deadlineSignal(SAVE_BUDGET_MS, options.signal);
  for (const id of unchecked) {
    if (signal.aborted) break;
    const model = {
      id,
      baseUrl: secret.baseUrl,
      apiKey: secret.apiKey,
      headers: secret.headers,
      allowPrivateEndpoint: options.allowPrivateEndpoint,
    };
    const found = await detectThinkingControl(model, { fetch: options.fetch, signal }).catch(
      (error) => {
        if (options.signal?.aborted) throw error;
        return undefined;
      },
    );
    if (found) listed[id] = { ...listed[id], ...found };
  }
  return Object.keys(listed).length > 0 ? listed : undefined;
}
