import type { DecisionModelSpec } from "../../../approvals/model-descriptor.js";

const PRICING_VERSION = "decision-pricing-2026-12-22";
const CALIBRATION = { confidenceScale: "linear", minPassProbability: 0.75 } as const;
const noDeploymentKey = () => undefined;

const OPENCODE_HOSTS = [
  {
    provider: "opencode-go",
    providerName: "OpenCode Go",
    pricingUrl: "https://opencode.ai/docs/console/go/",
  },
  {
    provider: "opencode",
    providerName: "OpenCode Zen",
    pricingUrl: "https://opencode.ai/docs/console/models/",
  },
] as const;

const OPENCODE_MODELS = [
  {
    id: "jev-1.14",
    label: "Jev 1.14",
    inputUsdPerMillion: 0.042,
  },
  {
    id: "gemini-decision-1",
    label: "Gemini Decision 1",
    inputUsdPerMillion: 0.1,
  },
  {
    id: "gpt-6-luna-decision",
    label: "GPT-6 Luna Decision",
    inputUsdPerMillion: 0.1,
  },
  {
    id: "jev-1.16",
    label: "Jev 1.16",
    inputUsdPerMillion: 0.042,
  },
  {
    id: "gemini-decision-2",
    label: "Gemini Decision 2",
    inputUsdPerMillion: 0.1,
  },
] as const;

export const openCodeDecisionModels: readonly DecisionModelSpec[] = OPENCODE_HOSTS.flatMap((host) =>
  OPENCODE_MODELS.map(
    (model): DecisionModelSpec => ({
      deploymentApiKey: noDeploymentKey,
      provider: host.provider,
      id: model.id,
      inputUsdPerMillion: model.inputUsdPerMillion,
      pricingVersion: PRICING_VERSION,
      pricingUrl: host.pricingUrl,
      calibration: CALIBRATION,
      catalog: {
        provider: host.provider,
        providerName: host.providerName,
        id: model.id,
        label: model.label,
        protocol: "decisions",
        billing: "Uses your API key",
        auth: "api-key",
      },
    }),
  ),
);
