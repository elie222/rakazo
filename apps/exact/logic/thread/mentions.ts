import type { SpaceNavigation } from "@rakazo/contracts";
import {
  buildComposerMentionOptions,
  composerMentionQuery,
  filterComposerMentionTargets,
  splitMentionText,
  toThreadMentionPayload,
} from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { rethrowBake, rpc } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { initial } from "../common/initial.ts";
import { openThread } from "./thread-store.ts";

type Picker = Result<"mentionPicker">;
type Bot = SpaceNavigation["spaces"][number]["bots"][number];

/** The most a picker lists at once; typing more of a name narrows it. */
const SHOWN = 6;
const CLOSED: Picker = { start: 0, end: 0, options: [] };

/** The Space's bots, read once each time a picker opens, so one opened later names a new bot. */
let roster: Promise<readonly Bot[]> | null = null;

async function readRoster(store: Store): Promise<readonly Bot[]> {
  const navigation = await rpc(store, "spaces/list", {});
  const space = navigation.spaces.find((entry) => entry.id === navigation.current.id);
  return (space?.bots ?? []).filter((bot) => !bot.parentBotId);
}

/** The bots a chat's composer can name, a group's own members first, with everyone in a group. */
async function targets(store: Store, kind: string, id: string) {
  roster ??= readRoster(store).catch((error) => {
    roster = null;
    throw error;
  });
  const bots = await roster;
  const members = kind === "group" ? (openThread(kind, id).snapshot?.members ?? []) : [];
  return buildComposerMentionOptions({
    query: "",
    includeEveryone: kind === "group",
    currentGroupId: kind === "group" ? id : null,
    groupMemberNames: members.map((member) => member.name),
    groupMemberBotIds: members.map((member) => member.botId),
    bots: bots.map((bot) => ({ id: bot.id, name: bot.name, color: bot.color })),
    groups: [],
    routines: [],
    connectors: [],
  });
}

/** What a sent message names: each bot whose `@Name` it holds. */
export async function messageMentions(store: Store, kind: string, id: string, text: string) {
  if (!text.includes("@")) return [];
  try {
    const known = await targets(store, kind, id);
    const named = splitMentionText(text, known).flatMap((part) => part.target ?? []);
    return toThreadMentionPayload(named);
  } catch (error) {
    // Without the roster the words still go; the server reads a group's mentions from them too.
    rethrowBake(error);
    return [];
  }
}

export const mentionSources: Pick<Sources, "mentionPicker"> = {
  // The caret is taken to be at the end of the draft, where a name is typed.
  mentionPicker: async ([kind, id, draft], store) => {
    const query = composerMentionQuery(draft);
    if (!query) {
      roster = null;
      return CLOSED;
    }
    const known = await targets(store, kind, id);
    return {
      start: query.start,
      end: query.end,
      options: filterComposerMentionTargets(known, query.query)
        .slice(0, SHOWN)
        .map((target) => ({
          id: `${target.kind}:${target.id}`,
          name: target.name,
          avatar: target.kind === "bot" ? botAvatar(target.id, target.color ?? "") : NO_AVATAR,
          initial: target.kind === "bot" ? initial(target.name) : "@",
        })),
    };
  },
};
