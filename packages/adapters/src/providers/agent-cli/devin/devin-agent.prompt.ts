/** Devin takes the bot's instructions as the first text of the prompt, with its tool rule added. */
export function devinPromptPrefix(instructions: string): string {
  return `${instructions}\nUse only the rakazo MCP tools. Never use built-in tools or external integrations.\n`;
}
