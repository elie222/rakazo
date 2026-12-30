export const assistantChatTools = { ask: "ask_muse", direct: "muse_chat" } as const;

export function assistantConnectionMode(server: {
  transport: string;
  endpoint?: string | null;
}): "ask" | "direct" | undefined {
  if (server.transport !== "streamable_http" || !server.endpoint) return;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/rakazo\/assistant\/(ask|direct)$/.exec(
    server.endpoint,
  );
  if (!match || Number(match[1]) > 65_535) return;
  return match[2] === "direct" ? "direct" : "ask";
}
