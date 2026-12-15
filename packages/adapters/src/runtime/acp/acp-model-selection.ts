import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { DEFAULT_THINKING_LEVEL } from "@rakazo/contracts";
import { clampCatalogThinkingLevel } from "@rakazo/core";
import type { AcpAgentDescriptor } from "./acp-agent.js";
import type { AcpConnection } from "./acp-connection.js";
import {
  extractAcpThinkingLevels,
  findAcpConfigOption,
  flattenAcpOptionValues,
} from "./acp-probe.js";

type Update = Record<string, unknown>;

/** Chooses the deployment model when the CLI offers a model choice for the session. */
export async function selectModel(
  agent: AcpConnection,
  sessionId: string,
  opened: Update | undefined,
  modelId: string,
  descriptor: AcpAgentDescriptor,
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<unknown> {
  const choice = findAcpConfigOption(opened?.configOptions, "model");
  // Running on whatever the CLI defaults to would spend the plan on a model nobody chose.
  if (!choice) throw new Error(`${descriptor.label} offers no model choice for its sessions.`);
  if (choice.currentValue === modelId) return opened?.configOptions;
  const values = flattenAcpOptionValues(choice.options);
  if (values.length && !values.includes(modelId)) {
    throw new Error(
      `${descriptor.label} on this server has no model "${modelId}". Set PI_DEFAULT_MODEL to one of: ${values.slice(0, 20).join(", ")}${values.length > 20 ? `, and ${values.length - 20} more the CLI lists` : ""}.`,
    );
  }
  const updated = await step(
    agent.request<Update>("session/set_config_option", {
      sessionId,
      configId: choice.id,
      value: modelId,
    }),
  );
  // Only trust configOptions returned for the newly selected model; never reuse the prior model's.
  return Array.isArray(updated?.configOptions) ? updated.configOptions : undefined;
}

/** Sets the session's thinking effort when the CLI exposes a `thought_level` config option. */
export async function selectThinkingLevel(
  agent: AcpConnection,
  sessionId: string,
  configOptions: unknown,
  thinkingLevel: AgentRunRequest["model"]["thinkingLevel"],
  reasoning: AgentRunRequest["model"]["reasoning"],
  step: <T>(work: Promise<T>) => Promise<T>,
): Promise<void> {
  const choice = findAcpConfigOption(configOptions, "thought_level");
  if (!choice || typeof choice.id !== "string") return;
  const values = extractAcpThinkingLevels(configOptions);
  if (values.length === 0) return;
  const requested = thinkingLevel ?? (reasoning === false ? "off" : DEFAULT_THINKING_LEVEL);
  const target = values.includes(requested)
    ? requested
    : clampCatalogThinkingLevel(requested, values);
  if (!target || choice.currentValue === target) return;
  await step(
    agent.request("session/set_config_option", {
      sessionId,
      configId: choice.id,
      value: target,
    }),
  );
}
