import type { ProviderSettingsField } from "@rakazo/contracts";
import type { MemoryProviderDefinition } from "../../../memory/memory-provider-descriptor.js";
import {
  connectionModeFields,
  MEMORY_SECRET_MIN_LENGTH,
  selfHostedLabel,
  serviceTarget,
} from "../../../memory/memory-provider-descriptor.js";
import {
  classifyLocalServiceSettings,
  localServiceRequiresPrivateEndpoint,
  revalidateLocalServiceSettings,
} from "../../../network/local-service-endpoint.js";
import {
  createHindsightProvider,
  parseRecallBanks,
  prepareHindsightConnection,
} from "./hindsight-memory-provider.js";

function apiKey(mode: string, required: boolean): ProviderSettingsField {
  return {
    key: "apiKey",
    label: "API key",
    kind: "secret",
    required,
    minLength: MEMORY_SECRET_MIN_LENGTH,
    maxLength: 4096,
    visibleWhen: { key: "mode", equals: mode },
  };
}

function toggle(key: string, label: string, on: boolean): ProviderSettingsField {
  return { key, label, kind: "toggle", required: true, default: String(on), advanced: true };
}

export const hindsightMemory: MemoryProviderDefinition = {
  settings: {
    displayName: "Hindsight",
    fields: [
      apiKey("cloud", true),
      // A self-hosted server runs without authentication by default.
      apiKey("local", false),
      ...connectionModeFields,
      {
        key: "recallBanks",
        label: "Recall from banks",
        kind: "list",
        required: false,
        maxLength: 2048,
        advanced: true,
        // The key can read other banks, so the banks recalled are part of what it reaches.
        scopesSecrets: true,
      },
      toggle("retainConversations", "Learn from conversations", true),
      {
        ...toggle("useSessions", "Use Sessions", false),
        description: "Store chat messages for batched memory extraction.",
        visibleWhen: { key: "retainConversations", equals: "true" },
      },
      {
        ...toggle("liveThoughts", "Live thoughts", true),
        description:
          "Recall details while the bot works. The session keeps your request, tool names and outcomes even if you stop the bot.",
        visibleWhen: { key: "useSessions", equals: "true" },
      },
      {
        ...toggle("toolExcerpts", "Include tool excerpts", false),
        description: "Also send short text from tool results. It may contain private data.",
        visibleWhen: { key: "liveThoughts", equals: "true" },
      },
      toggle("autoRecall", "Recall automatically", true),
      {
        key: "recallBudget",
        label: "Recall depth",
        kind: "select",
        required: true,
        default: "mid",
        options: [
          { value: "low", label: "Low" },
          { value: "mid", label: "Medium" },
          { value: "high", label: "High" },
        ],
        advanced: true,
      },
      {
        key: "recallFacts",
        label: "What to recall",
        kind: "select",
        required: true,
        default: "false",
        options: [
          { value: "false", label: "Summaries" },
          { value: "true", label: "Summaries and facts" },
        ],
        advanced: true,
      },
      toggle("skipUnrelated", "Skip unrelated memories", false),
      {
        ...toggle("sharedSpaceBankOnly", "Write shared memories only to Space bank", false),
        description:
          "In Shared scope, write new memories and reflections only to the Space bank while still recalling existing bot memories.",
      },
      {
        ...toggle("asyncSave", "Save memories in the background", false),
        description: "Queue save_memory calls instead of waiting for extraction to finish.",
      },
    ],
    connectionLabel: (settings) =>
      settings.mode === "local" ? selfHostedLabel(settings) : "Hindsight Cloud",
  },
  requiresPrivateEndpoint: localServiceRequiresPrivateEndpoint,
  classifySettings: classifyLocalServiceSettings,
  revalidate: revalidateLocalServiceSettings,
  prepare: prepareHindsightConnection,
  create: createHindsightProvider,
  credentialTarget: hindsightTarget,
};

function hindsightTarget(settings: Record<string, string>): string {
  // The key can read other banks, so the banks recalled are part of what it reaches.
  const recallBanks = parseRecallBanks(settings.recallBanks).sort();
  return JSON.stringify([serviceTarget(settings, "cloud"), recallBanks]);
}
