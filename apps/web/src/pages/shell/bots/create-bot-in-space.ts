import type { Bot, Space } from "@rakazo/contracts";
import type { RpcClient } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import type { CreateBotDialogInput } from "./create-bot-dialog";

/** Creates a bot in the chosen space, then opens it without mixing two spaces' state. */
export async function createBotInSpace(
  input: CreateBotDialogInput,
  deps: {
    client: RpcClient;
    spaceId: string | null;
    spaces: readonly Space[];
    startFocusPrompt: (botId: string, immediate: boolean, client?: RpcClient) => Promise<void>;
    openSpaceChat: (spaceId: string, path: string) => void;
    openCreatedBot: (bot: Bot) => void;
    closeDialog: () => void;
    refreshBots: () => Promise<void>;
    firstBot: boolean;
  },
): Promise<void> {
  const { spaceId: targetSpaceId, ...createInput } = input;
  const otherSpace = Boolean(targetSpaceId && targetSpaceId !== deps.spaceId);
  const client = otherSpace ? rpcForSpace(targetSpaceId!) : deps.client;
  const bot = await client.bots.create({ ...createInput, notifyOnFinish: true });
  deps.closeDialog();
  if (otherSpace) {
    const first = (deps.spaces.find((space) => space.id === targetSpaceId)?.bots.length ?? 0) === 0;
    await deps.startFocusPrompt(bot.id, first, rpcForSpace(targetSpaceId!));
    deps.openSpaceChat(targetSpaceId!, `/app/${bot.id}`);
    return;
  }
  deps.openCreatedBot(bot);
  await deps.startFocusPrompt(bot.id, deps.firstBot);
  await deps.refreshBots();
}
