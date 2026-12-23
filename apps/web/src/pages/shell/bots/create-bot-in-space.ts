import type { Bot } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RefObject } from "react";
import type { RpcClient } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import type { CreateBotDialogInput } from "./create-bot-dialog";

// The shell that mounts in the new bot's space offers its focus card.
let pendingFocusBotId: string | null = null;

/** True once, when `botId` is the bot created in another space. */
export function takeFocusPrompt(botId: string): boolean {
  if (botId !== pendingFocusBotId) return false;
  pendingFocusBotId = null;
  return true;
}

/** Creates a bot in the chosen space, then opens it without mixing two spaces' state. */
export async function createBotInSpace(
  { spaceId, ...input }: CreateBotDialogInput,
  client: RpcClient,
  shell: {
    navigationRevision: RefObject<number>;
    openSpaceChat: (spaceId: string, path: string) => void;
    openCreatedBot: (bot: Bot) => void;
    refreshBots: () => Promise<void>;
    startFocusPrompt: (botId: string) => Promise<void>;
    closeDialog: () => void;
  },
): Promise<void> {
  const revision = shell.navigationRevision.current;
  const bot = await (spaceId ? rpcForSpace(spaceId) : client).bots.create({
    ...input,
    notifyOnFinish: true,
  });
  shell.closeDialog();
  if (shell.navigationRevision.current !== revision) {
    if (!spaceId) await bestEffort("refresh bots after creating one", shell.refreshBots());
    return;
  }
  if (spaceId) {
    pendingFocusBotId = bot.id;
    shell.openSpaceChat(spaceId, `/app/${bot.id}`);
    return;
  }
  shell.openCreatedBot(bot);
  await shell.startFocusPrompt(bot.id);
  await bestEffort("refresh bots after creating one", shell.refreshBots());
}
