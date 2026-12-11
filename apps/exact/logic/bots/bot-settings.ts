import type { Bot } from "@rakazo/contracts";
import { BUILTIN_TOOL_NAMES, disabledBuiltinToolSet, isBuiltinToolName } from "@rakazo/contracts";
import { parseBotEmailName, suggestedEmailName } from "@rakazo/contracts/bot-email";
import { humanizeToolName } from "@rakazo/core/app-catalog";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { keepMadeFile } from "../thread/attachments.ts";
import { forgetThread } from "../thread/thread-store.ts";
import { botAvatar } from "./avatar.ts";

/** Starting or stopping a bot's own computer waits on the machine. */
const COMPUTER_TIMEOUT_MS = 120_000;

const builtinTools = BUILTIN_TOOL_NAMES.map((name) => ({
  name,
  label: humanizeToolName(name),
})).sort((a, b) => a.label.localeCompare(b.label));

export function botEmailDetails(
  email: { domain: string; address: string | null } | null,
  botName: string,
): Result<"botEmail"> {
  return {
    domain: email?.domain ?? "",
    address: email?.address ?? "",
    suggested: suggestedEmailName(botName),
  };
}

/** The switches a bot's settings save at once, by the key the screen sends. */
const SWITCHES = {
  notify: "notifyOnFinish",
  readAloud: "autoSpeak",
  checkIns: "dailyCheckIns",
  crossSpace: "crossSpaceCommunication",
  fleet: "fleetManagement",
} as const;

/**
 * The rows offered only while the bot has them changed from the default, so they can be put
 * back. Once a row shows for a bot it stays, so switching it back does not hide it mid-edit.
 */
const offered = new Map<string, Set<string>>();

function offers(bot: Bot): string[] {
  const shown = offered.get(bot.id) ?? new Set<string>();
  offered.set(bot.id, shown);
  if (bot.autoSpeak || bot.voiceId) shown.add("readAloud");
  if (bot.replyMode === "messages") shown.add("briefUpdates");
  if (bot.dailyCheckIns === false) shown.add("checkIns");
  if (bot.crossSpaceCommunication === false) shown.add("crossSpace");
  if (bot.fleetManagement === false) shown.add("fleet");
  return [...shown];
}

const EMAIL_PROBLEMS = {
  length: "Use 2 to 64 characters",
  taken: "That address isn't available",
  characters: "Use letters, numbers, dots, dashes or underscores",
} as const;

/** The file an export is saved as, named for the bot as the web names it. */
function exportName(name: string): string {
  return `${name.toLowerCase().replace(/\s+/g, "-")}-export.json`;
}

export const botSettingsSources: Pick<
  Sources,
  | "botSettings"
  | "saveBot"
  | "archiveBot"
  | "deleteBot"
  | "switchBot"
  | "setBotBuiltinTool"
  | "botVoices"
  | "pickBotVoice"
  | "restoreInstructions"
  | "botEmail"
  | "claimBotEmail"
  | "exportBot"
  | "clearConversation"
> = {
  botSettings: async ([botId], store) => {
    const bot = await rpc(store, "bots/get", { botId });
    const disabled = disabledBuiltinToolSet(bot.disabledBuiltinTools);
    const details: Result<"botSettings"> = {
      id: bot.id,
      spaceId: bot.spaceId ?? "",
      avatarValue: bot.color ?? "",
      avatarSet: bot.avatarSet ?? "",
      keepsMatchingDefault:
        bot.avatarSetPinned === true &&
        bot.avatarSet !== undefined &&
        bot.avatarSet === bot.defaultAvatarSet,
      avatar: botAvatar(bot.id, bot.color ?? "", bot.avatarSet),
      name: bot.name,
      instructions: bot.instructions,
      description: bot.description ?? "",
      notify: bot.notifyOnFinish ?? true,
      briefUpdates: bot.replyMode === "messages",
      ownComputer: bot.computerMode === "dedicated",
      readAloud: bot.autoSpeak ?? false,
      checkIns: bot.dailyCheckIns ?? true,
      crossSpace: bot.crossSpaceCommunication ?? true,
      fleet: bot.fleetManagement ?? true,
      voice: bot.voiceId ?? "",
      offers: offers(bot),
      tools: builtinTools.map((tool) => ({ ...tool, disabled: disabled.has(tool.name) })),
      history: (bot.instructionHistory ?? []).map((version) => ({
        id: version.id,
        at: Date.parse(version.createdAt),
        reason: version.reason,
        instructions: version.instructions,
      })),
    };
    return details;
  },

  // `was` is the instructions this person started from, so the server refuses to overwrite
  // an edit made elsewhere since.
  saveBot: ([botId, name, instructions, was, description, wasDescription], store) =>
    reply(async () => {
      await rpc(store, "bots/update", {
        botId,
        name: name.trim(),
        ...(instructions.trim() === was.trim()
          ? {}
          : { instructions: instructions.trim(), expectedInstructions: was }),
        ...(description.trim() === wasDescription.trim()
          ? {}
          : { description: description.trim() }),
      });
    }),

  archiveBot: ([botId], store) =>
    reply(async () => {
      await rpc(store, "bots/archive", { botId });
    }),

  deleteBot: ([botId, deleteMemories], store) =>
    reply(async () => {
      await rpc(store, "bots/remove", { botId, deleteMemories });
    }),

  // Each switch saves as soon as it moves, as on the other clients. The bot's own computer is
  // started or released through its own call.
  switchBot: ([botId, key, on], store) =>
    reply(async () => {
      if (key === "ownComputer") {
        await rpc(
          store,
          "bots/setComputer",
          { botId, mode: on ? "dedicated" : "team" },
          { timeout: COMPUTER_TIMEOUT_MS },
        );
        return;
      }
      if (key === "briefUpdates") {
        await rpc(store, "bots/update", { botId, replyMode: on ? "messages" : "chat" });
        return;
      }
      const field = SWITCHES[key as keyof typeof SWITCHES];
      if (!field) throw new Refusal("That setting can't be changed here.");
      await rpc(store, "bots/update", { botId, [field]: on });
    }),

  setBotBuiltinTool: ([botId, name, enabled, previous], store) =>
    reply(async () => {
      if (!isBuiltinToolName(name)) throw new Refusal("That tool can't be changed here.");
      const disabled = disabledBuiltinToolSet(previous);
      if (enabled === !disabled.has(name)) return;
      if (enabled) disabled.delete(name);
      else disabled.add(name);
      await rpc(store, "bots/update", {
        botId,
        disabledBuiltinTools: [...disabled],
        expectedDisabledBuiltinTools: previous,
      });
    }),

  botVoices: async (_args, store) => {
    const [voices, status] = await Promise.all([
      rpc(store, "voice/voices", {}),
      bestEffort("read bot voice availability", rpc(store, "voice/status", {})),
    ]);
    return {
      voices: voices.map((voice) => ({ id: voice.id, label: voice.label })),
      ready: status?.ready ?? false,
    };
  },

  pickBotVoice: ([botId, voiceId], store) =>
    reply(async () => {
      await rpc(store, "bots/update", { botId, voiceId: voiceId || null });
    }),

  restoreInstructions: ([botId, versionId, expected], store) =>
    reply(async () => {
      await rpc(store, "bots/restoreInstructions", {
        botId,
        versionId,
        expectedInstructions: expected,
      });
    }),

  // `domain` is "" when this server receives no email.
  botEmail: async ([botId, botName], store) => {
    const email = await rpc(store, "bots/emailAddress", { botId });
    return botEmailDetails(email, botName);
  },

  claimBotEmail: async ([botId, name], store) => {
    let address = "";
    const result = await reply(async () => {
      const parsed = parseBotEmailName(name);
      if (parsed.problem) throw new Refusal(EMAIL_PROBLEMS[parsed.problem]);
      ({ address } = await rpc(store, "bots/claimEmailAddress", { botId, name: parsed.name }));
    });
    return { address, ...result };
  },

  exportBot: async ([botId, botName], store, storage) => {
    let path = "";
    const answer = await reply(async () => {
      path = await keepMadeFile(storage, `export-${botId}`, exportName(botName), async () =>
        JSON.stringify(await rpc(store, "export/bot", { botId }), null, 2),
      );
    });
    return { ...answer, path, name: exportName(botName) };
  },

  // The open transcript is read again, since it now holds nothing.
  clearConversation: ([botId], store) =>
    reply(async () => {
      await rpc(store, "threads/clear", { botId });
      forgetThread("bot", botId);
    }),
};
