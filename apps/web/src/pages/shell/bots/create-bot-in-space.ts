import type { Bot, Space } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { RpcClient } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import type { CreateBotDialogInput } from "./create-bot-dialog";
import { rememberFocusPrompt } from "./pending-focus-prompt";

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
    const target = await bestEffort(
      "read the target space before its focus prompt",
      client.spaces.list().then((navigation) => navigation.current.bots),
    );
    const bots = target ?? deps.spaces.find((space) => space.id === targetSpaceId)?.bots ?? [];
    rememberFocusPrompt(
      bot.id,
      bots.every((entry) => entry.status === "archived"),
    );
    deps.openSpaceChat(targetSpaceId!, `/app/${bot.id}`);
    return;
  }
  deps.openCreatedBot(bot);
  await deps.startFocusPrompt(bot.id, deps.firstBot);
  await bestEffort("refresh bots after creating one", deps.refreshBots());
}
