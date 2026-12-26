/** File paths refer to the bot computer. The CLI also knows a different read_file. */
export function fileToolInstructions(server?: string, tools: readonly string[] = []): string {
  if (!server) return "";
  const files = ["list_files", "read_file", "write_file", "attach_file", "open_path", "shell"]
    .filter((name) => tools.includes(name))
    .map((name) => `${server}_${name}`);
  if (!files.length) return "";
  const shell = tools.includes("shell")
    ? ` For shell commands use ${server}_shell and read its output directly.`
    : "";
  return `\n\nFiles and attachments live on the bot computer. Use only its MCP tools (${files.join(", ")}) as listed, keeping any mcp_ prefix. Never use local CLI tools.${shell}`;
}
