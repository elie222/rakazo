import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { BOT } from "./thread-fixture";

let seq = 0;

export function message(
  role: ThreadMessage["role"],
  blocks: MessageBlock[],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  seq += 1;
  return {
    id: `message-${seq}`,
    threadId: "thread-1",
    seq,
    role,
    blocks,
    ...(role === "bot" ? { botId: BOT.botId } : {}),
    createdAt: new Date(Date.UTC(2026, 9, 26, 9, seq)).toISOString(),
    ...extra,
  };
}

export const user = (text: string, extra?: Partial<ThreadMessage>) =>
  message("user", [{ kind: "text", text }], extra);
export const bot = (blocks: MessageBlock[], extra?: Partial<ThreadMessage>) =>
  message("bot", blocks, extra);
export const say = (text: string, extra?: Partial<ThreadMessage>) =>
  bot([{ kind: "text", text }], extra);
