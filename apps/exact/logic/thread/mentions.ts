import type { SpaceNavigation } from "@rakazo/contracts";
import {
  buildComposerMentionOptions,
  composerMentionQuery,
  filterComposerMentionTargets,
  splitMentionText,
  toThreadMentionPayload,
} from "@rakazo/core/thread-cards";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, rpc, serverBase } from "../api/client.ts";
import { botAvatar, NO_AVATAR } from "../bots/avatar.ts";
import { initial } from "../common/initial.ts";
import { openThread, threadLiveSnapshot } from "./thread-store.ts";

type Picker = Result<"mentionPicker">;

const optionId = (target: { kind: string; id: string }) => `${target.kind}:${target.id}`;
type Bot = SpaceNavigation["spaces"][number]["bots"][number];

/** The most a picker lists at once; typing more of a name narrows it. */
const SHOWN = 6;
const CLOSED: Picker = { start: 0, end: 0, options: [] };

/**
 * The Space's bots, read again each time a picker opens, so one opened later names a new bot. They
 * are kept for the server, account and Space they were read in, so a send names the bot picked
 * without reading them again.
 */
let roster: { key: string; bots: Promise<readonly Bot[]> } | null = null;
let pickerOpen = false;

const rosterKey = (store: Store) =>
  [serverBase(store), store.get(KEPT.token), store.get(KEPT.space)].join("\n");

async function readRoster(store: Store): Promise<readonly Bot[]> {
  const navigation = await rpc(store, "spaces/list", {});
  const space = navigation.spaces.find((entry) => entry.id === navigation.current.id);
  return (space?.bots ?? []).filter((bot) => !bot.parentBotId);
}

/** The bots a chat's composer can name, a group's own members first, with everyone in a group. */
async function targets(store: Store, kind: string, id: string) {
  const key = rosterKey(store);
  if (roster?.key !== key) {
    const read = readRoster(store).catch((error) => {
      if (roster?.bots === read) roster = null;
      throw error;
    });
    roster = { key, bots: read };
  }
  const bots = await roster.bots;
  const members = kind === "group" ? (threadLiveSnapshot(openThread(kind, id))?.members ?? []) : [];
  return buildComposerMentionOptions({
    query: "",
    includeEveryone: kind === "group",
    currentGroupId: kind === "group" ? id : null,
    groupMemberNames: members.map((member) => member.name),
    groupMemberBotIds: members.map((member) => member.botId),
    bots,
    groups: [],
    routines: [],
    connectors: [],
  });
}

/**
 * What a sent message names: each bot whose `@Name` it holds. A name two bots share names the one
 * picked (`picked` holds the picker's option ids).
 */
export async function messageMentions(
  store: Store,
  kind: string,
  id: string,
  text: string,
  picked: readonly string[],
) {
  if (!text.includes("@")) return [];
  try {
    const all = await targets(store, kind, id);
    const chosen = (target: (typeof all)[number]) => picked.includes(optionId(target));
    const known = [...all.filter(chosen), ...all.filter((target) => !chosen(target))];
    const named = splitMentionText(text, known).flatMap((part) => part.target ?? []);
    return toThreadMentionPayload(named);
  } catch (error) {
    // A bot picked from the list must be named, so its send fails and can be tried again. Without
    // one picked, the words still go; the server reads a group's mentions from them too.
    rethrowBake(error);
    if (picked.length > 0) throw error;
    return [];
  }
}

export const mentionSources: Pick<Sources, "mentionPicker"> = {
  // The caret is taken to be at the end of the draft, where a name is typed.
  mentionPicker: async ([kind, id, draft], store) => {
    const query = composerMentionQuery(draft);
    if (!query) {
      pickerOpen = false;
      return CLOSED;
    }
    if (!pickerOpen) roster = null;
    pickerOpen = true;
    const known = await targets(store, kind, id);
    return {
      start: query.start,
      end: query.end,
      options: filterComposerMentionTargets(known, query.query)
        .slice(0, SHOWN)
        .map((target) => ({
          id: optionId(target),
          name: target.name,
          avatar:
            target.kind === "bot"
              ? botAvatar(target.id, target.color ?? "", target.avatarSet)
              : NO_AVATAR,
          initial: target.kind === "bot" ? initial(target.name) : "@",
        })),
    };
  },
};
