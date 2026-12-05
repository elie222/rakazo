import type { AgentRunRequest } from "@rakazo/adapter-kit";

export function buildKimiReplayPrompt(
  input: Pick<AgentRunRequest, "instructions" | "history" | "prompt">,
): string {
  return JSON.stringify({
    instructions: input.instructions,
    history: input.history.map(({ role, content }) => ({ role, content })),
    prompt: input.prompt,
  });
}
