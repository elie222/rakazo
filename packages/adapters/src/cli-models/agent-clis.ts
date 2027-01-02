import type { Api, Model } from "@earendil-works/pi-ai";
import { modelProviderDefinition } from "../models/model-provider-registry.js";
import { antigravityAgent } from "../providers/agent-cli/antigravity/antigravity-agent.js";
import { kimiCodeAgent } from "../providers/agent-cli/kimi-code/kimi-code-agent.js";
import { mistralVibeAgent } from "../providers/agent-cli/mistral-vibe/mistral-vibe-agent.js";
import { openCodeAgent } from "../providers/agent-cli/opencode/opencode-agent.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";

import { ownerCliProfileRoot } from "./owner-cli-profile.js";

/** The agent CLIs a deployment model can run on, each described by its own provider. */
const agentClis: readonly AcpAgentDescriptor[] = [
  openCodeAgent,
  antigravityAgent,
  kimiCodeAgent,
  mistralVibeAgent,
];

export function agentCli(provider: string): AcpAgentDescriptor | undefined {
  return agentClis.find((descriptor) => descriptor.id === provider);
}

/** An operator explicitly mounts private, persistent profiles on every server process. */
export function ownerCliProfilesEnabled(): boolean {
  return process.platform === "linux" && Boolean(ownerCliProfileRoot());
}

export function hasOwnerCliProfiles(provider: string): boolean {
  return ownerCliProfilesEnabled() && Boolean(agentCli(provider)?.forOwnerHome);
}

/** Inbound deliveries cannot spend a member's personal plan. */
export function inboundModelRefusal(provider?: string | null) {
  return provider && hasOwnerCliProfiles(provider)
    ? "Choose a different model for webhook, GitHub, chat or email triggers."
    : undefined;
}

/** Agent CLIs that also support ordinary personal connections in Settings → Models. */
export function connectableAgentClis(): readonly AcpAgentDescriptor[] {
  return agentClis.filter(
    (descriptor) => modelProviderDefinition(descriptor.id)?.cliConnection !== undefined,
  );
}

/**
 * What the rest of Rakazo knows about a model an agent CLI runs: only whether it sees images,
 * which the CLI's descriptor says. The CLI keeps its own limits, and its plan pays, so no cost.
 */
export function agentCliModel(descriptor: AcpAgentDescriptor, id: string): Model<Api> {
  return {
    id,
    name: id,
    api: "acp",
    provider: descriptor.id,
    baseUrl: "",
    reasoning: false,
    input: descriptor.acceptsImages ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 0,
    maxTokens: 0,
  } as Model<Api>;
}
