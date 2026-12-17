import type { ModelsSimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { estimateModelContextTokens } from "../../models/model-context.js";
import { IMAGE_RETURNING_COMPUTER_TOOLS } from "../../models/model-vision.js";
import {
  imagePartCount,
  ModelImageLimitError,
  normalizedImageLimit,
  pruneStalePageStateContext,
  requiredRebuildImageCount,
  unreadToolResults,
} from "../context/context-pruning.js";
import { ContextBudgetError } from "../context/context-selection.js";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "./models/pi-openai-compatible-provider.js";
import { estimatePiImageTokens } from "./pi-image-context.js";
import type { FallbackStreamState } from "./pi-runtime-fallback.js";
import {
  cappedRequestedOutput,
  operatorMaxTokens,
  resolveCompletionMaxTokens,
} from "./pi-runtime-limits.js";
import type { RuntimeModelTarget } from "./pi-runtime-models.js";
import {
  cardOutputCeiling,
  modelForCompletion,
  modelTargetKey,
  resolveRuntimeModel,
  sameModelTarget,
} from "./pi-runtime-models.js";

/**
 * Same rule as the primary model (modelAcceptsImageInput): the catalog's input
 * modalities decide for native providers, and the connection's acceptsImages flag
 * only applies to OpenAI-compatible models, whose runtime model is built from it.
 */
function fallbackSeesImages(candidate: RuntimeModelTarget): boolean {
  return (
    candidate.model.input.includes("image") &&
    (candidate.config.provider !== OPENAI_COMPATIBLE_PROVIDER_ID ||
      candidate.config.acceptsImages !== false)
  );
}

function unreadEvidence(messages: TranscriptContext["messages"]) {
  return unreadToolResults(messages).map((message) => ({
    id: message.toolCallId,
    text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
    images: message.content.filter((part) => part.type === "image"),
  }));
}

function backupFit(
  candidate: RuntimeModelTarget,
  context: TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
  state: FallbackStreamState,
): "whole" | "shortened" | { reason: string } {
  const imageLimit = normalizedImageLimit(candidate.config.maxImagesPerPrompt);
  if (imageLimit !== undefined && requiredRebuildImageCount(context.messages) > imageLimit)
    return { reason: "The request exceeds the backup model's image limit." };
  const output = resolveCompletionMaxTokens(
    candidate.model.maxTokens,
    candidate.config.maxTokens,
    cappedRequestedOutput(
      options?.maxTokens,
      state.outputCaps?.get(modelTargetKey(candidate.config)),
    ),
    candidate.model.reasoning,
    candidate.model.contextWindow,
    operatorMaxTokens(candidate.model),
  );
  const before = unreadEvidence(pruneStalePageStateContext(context.messages));
  try {
    const prepared = state.prepareForTarget(candidate, context, output);
    context = prepared.context;
    if (
      !prepared.bounded &&
      estimateModelContextTokens(context, estimatePiImageTokens) + output >
        candidate.model.contextWindow
    )
      return { reason: "Conversation exceeds the backup model's context limit." };
  } catch (error) {
    if (error instanceof ModelImageLimitError)
      return { reason: "The request exceeds the backup model's image limit." };
    if (error instanceof ContextBudgetError)
      return { reason: "Conversation exceeds the backup model's context limit." };
    throw error;
  }
  const hasImages = context.messages.some((message) => imagePartCount(message) > 0);
  if (
    (state.requiresImageInput() ||
      hasImages ||
      state.request.tools.some((tool) => IMAGE_RETURNING_COMPUTER_TOOLS.has(tool.name))) &&
    !fallbackSeesImages(candidate)
  ) {
    return { reason: "The backup model cannot use the images required by this request." };
  }
  const after = unreadEvidence(context.messages);
  return before.every((result, index) => {
    const retained = after[index];
    return (
      retained?.id === result.id &&
      retained.images.length === result.images.length &&
      retained.images.every(
        (image, index) =>
          image.data === result.images[index]?.data &&
          image.mimeType === result.images[index]?.mimeType,
      ) &&
      (result.text === "" ||
        retained.text === result.text ||
        retained.text.startsWith(`${result.text}\n`))
    );
  })
    ? "whole"
    : "shortened";
}

export function createBackupSelector(
  state: FallbackStreamState,
  signal: AbortSignal,
  contextForBackup: () => TranscriptContext,
  options: ModelsSimpleStreamOptions | undefined,
) {
  // A later model call can shed evidence the previous call needed before it could continue.
  const contextSkips = new Set<string>();
  for (const [key, outcome] of state.backupOutcomes) {
    if (outcome.status === "skipped" && !state.attempted.has(key)) state.backupOutcomes.delete(key);
  }
  const { fallbackModels: choices = [], contextBudgetTokens } = state.request;
  // This selector belongs to one call, whose unread results and tool definitions stay fixed.
  const deferred = new Map<string, RuntimeModelTarget>();
  let context: TranscriptContext | undefined;
  return async (current: RuntimeModelTarget): Promise<RuntimeModelTarget | undefined> => {
    for (const choice of choices) {
      if (signal.aborted) return undefined;
      if (!choice) continue;
      const key = modelTargetKey(choice);
      if (state.attempted.has(key) || contextSkips.has(key) || deferred.has(key)) continue;
      if (sameModelTarget(choice, current.config)) {
        state.attempted.add(key);
        continue;
      }
      const skip = (reason: string, scope: "run" | "call" = "run") => {
        (scope === "call" ? contextSkips : state.attempted).add(key);
        state.backupOutcomes.set(key, {
          provider: choice.provider,
          modelId: choice.id,
          status: "skipped",
          reason,
        });
      };
      try {
        const config = state.request.resolveFallbackModel
          ? await state.request.resolveFallbackModel(
              choice.provider,
              choice.id,
              choice.connectionId,
            )
          : (choice as AgentRunRequest["model"]);
        if (signal.aborted) return undefined;
        if (config.provider !== choice.provider || config.id !== choice.id) {
          skip("The saved backup connection no longer matches this model.");
          continue;
        }
        // Never borrow the primary or process-wide key for a backup. Production resolves
        // each candidate lazily from the authenticated user's Space-scoped credential store.
        if (!config.apiKey && !config.oauth && config.provider !== OPENAI_COMPATIBLE_PROVIDER_ID) {
          skip("No credential is available for the backup model.");
          continue;
        }
        const resolved = resolveRuntimeModel(config);
        if (
          !resolved.model ||
          resolved.model.provider !== config.provider ||
          resolved.model.id !== config.id
        ) {
          skip("The backup model is unavailable.");
          continue;
        }
        const candidate: RuntimeModelTarget = {
          config,
          models: resolved.models,
          model: modelForCompletion(resolved.model, config.maxTokens, contextBudgetTokens),
          cardMaxTokens: cardOutputCeiling(resolved.model, resolved.hasCardCeiling),
          apiKey: resolved.apiKey,
          credentials: resolved.credentials,
        };
        if (choice.thinkingLevel && choice.thinkingLevel !== "off" && !candidate.model.reasoning) {
          skip("The backup model does not support the requested thinking level.");
          continue;
        }
        context ??= contextForBackup();
        const fit = backupFit(candidate, context, options, state);
        if (typeof fit === "object") {
          skip(fit.reason, "call");
          continue;
        }
        if (fit === "whole") {
          state.attempted.add(key);
          return candidate;
        }
        // Prefer complete evidence, but keep this backup available if the others fail.
        deferred.set(key, candidate);
      } catch (error) {
        // Never log the message: credential diagnostics can quote the key.
        const failure = (error ?? {}) as { name?: unknown; code?: unknown; status?: unknown };
        getLogger().warn("model.backup.unavailable", {
          runId: state.request.runId,
          provider: choice.provider,
          model: choice.id,
          "error.type": typeof failure.name === "string" ? failure.name : typeof error,
          ...(typeof failure.code === "string" ? { "error.code": failure.code } : {}),
          ...(typeof failure.status === "number" ? { "error.status": failure.status } : {}),
        });
        skip("The backup connection or request could not be prepared.");
      }
    }
    const first = deferred.entries().next().value;
    if (!first || signal.aborted) return undefined;
    const [key, candidate] = first;
    state.attempted.add(key);
    deferred.delete(key);
    return candidate;
  };
}
