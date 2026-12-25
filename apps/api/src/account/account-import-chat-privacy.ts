import type { PrismaClient } from "@rakazo/db";
import { setBotNotifyFor, setThreadMuteFor } from "@rakazo/db";

/** Which bots are private, and the exporter's own mutes, written once the history is in. */
export class ImportedChatPrivacy {
  private readonly privateBots: string[] = [];
  private readonly threadMutes = new Map<string, boolean>();
  /** A private bot's mute goes on the importer's own chat, which exists once the bot is private. */
  private readonly privateBotMutes = new Map<string, boolean>();

  /** A chat with its exported mute; a bot's chat also says whether the bot is private. */
  add(
    chat: { muted?: boolean | null; conversationMode?: string },
    threadId: string,
    botId?: string,
  ) {
    const privateBot = botId && chat.conversationMode === "private" ? botId : undefined;
    if (privateBot) this.privateBots.push(privateBot);
    if (chat.muted === null || chat.muted === undefined) return;
    if (privateBot) this.privateBotMutes.set(privateBot, chat.muted);
    else this.threadMutes.set(threadId, chat.muted);
  }

  /** After the messages: a private bot hides the history from its shared days, and each read
   * row starts caught up. */
  async write(prisma: PrismaClient, owner: { spaceId: string; userId: string }) {
    if (this.privateBots.length)
      await prisma.bot.updateMany({
        where: { id: { in: this.privateBots } },
        data: { conversationMode: "private" },
      });
    for (const [threadId, muted] of this.threadMutes)
      await setThreadMuteFor(prisma, { ...owner, threadId }, muted, { record: true });
    for (const [botId, muted] of this.privateBotMutes)
      await setBotNotifyFor(prisma, { ...owner, botId }, !muted, { record: true });
  }
}
