import { HttpDecisionProvider } from "../../../approvals/http-decisions.js";
import type { DecisionModelDescriptor } from "../../../approvals/model-descriptor.js";

const hosts = [
  {
    provider: "opencode-go",
    providerName: "OpenCode Go",
    pricingUrl: "https://opencode.ai/docs/console/go/#decision-models",
  },
  {
    provider: "opencode",
    providerName: "OpenCode",
    pricingUrl: "https://opencode.ai/docs/console/models/#jev",
  },
] as const;

const models = [
  { id: "jev-1.14", label: "Jev 1.14", inputUsdPerMillion: 0.042 },
  { id: "gemini-decision-1", label: "Gemini Decision 1", inputUsdPerMillion: 0.1 },
  // Use the higher long-context rate for reservations and estimates without reported cost.
  { id: "gpt-6-luna-decision", label: "GPT 6 Luna Decision", inputUsdPerMillion: 0.2 },
];

export const openCodeDecisionModels: DecisionModelDescriptor[] = hosts.flatMap(
  ({ provider, providerName, pricingUrl }) =>
    models.map(({ id, label, inputUsdPerMillion }) => ({
      provider,
      id,
      inputUsdPerMillion,
      pricingUrl,
      pricingVersion: "decision-pricing-2026-12-11",
      calibration: { confidenceScale: "linear", minPassProbability: 0.75 },
      create: (options) => new HttpDecisionProvider(provider, options),
      deploymentApiKey: () => undefined,
      catalog: {
        provider,
        providerName,
        id,
        label,
        protocol: "decisions",
        billing: "Uses your API key",
        auth: "api-key",
      },
    })),
);
