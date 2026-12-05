import type { AgentRunRequest } from "@rakazo/adapter-kit";

export function renderKimiTextPrompt(
  request: Pick<AgentRunRequest, "instructions" | "history" | "prompt">,
) {
  return JSON.stringify({
    instructions: request.instructions,
    history: request.history.map(({ role, content }) => ({ role, content })),
    prompt: request.prompt,
  });
}
