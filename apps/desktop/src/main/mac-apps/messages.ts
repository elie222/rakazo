import { MacMessagesChat, MacMessagesOperation, MacMessagesResults } from "@rakazo/contracts";
import { reportDesktopError } from "../system/monitoring.js";
import type { MacAppContext, MacAppHandler } from "./mac-apps.js";
import { CANCELLED, cut, helperFailure, oneLine, UNAVAILABLE } from "./mac-apps.js";

type Fields = Record<string, unknown> | null | undefined;

/** The most the Send confirm shows in full; the person approves exactly what is sent. */
const CONFIRMABLE_CHARS = 1000;
const CONFIRMABLE_LINES = 20;

/** Names only the action: the answer holds the person's texts and contacts. */
function unreadable(action: MacMessagesOperation["action"]) {
  reportDesktopError(new Error(`Messages answer failed validation (${action})`), "desktop.ipc", {
    "ipc.channel": "macApps",
  });
  return UNAVAILABLE;
}

async function chat(
  helper: MacAppContext["helper"],
  id: string,
  action: MacMessagesOperation["action"],
) {
  const answer = await helper("chat", { chat: id });
  if (!answer.ok) return helperFailure(answer);
  const data = answer.data as Fields;
  const parsed = MacMessagesChat.safeParse({
    ...data,
    name: cut(data?.name),
    people: data?.people,
  });
  return parsed.success && parsed.data.id === id ? parsed.data : unreadable(action);
}

/**
 * The person's own texts in the Mac's Messages app. Reading needs Full Disk Access and sending
 * needs control of Messages.
 */
export const messagesHandler: MacAppHandler = {
  async prepare(input, { helper, confirmSend }) {
    const parsed = MacMessagesOperation.safeParse(input);
    if (!parsed.success) return UNAVAILABLE;
    const operation = parsed.data;

    const access = await helper("access");
    if (!access.ok) return helperFailure(access);

    if (operation.action === "read_mac_messages") {
      const { chat: id, limit = 20 } = operation.input;
      const target = id ? await chat(helper, id, operation.action) : undefined;
      if (target && "status" in target) return target;
      return {
        perform: async () => {
          const recent = await helper("recent", {
            chat: id,
            people: target?.people,
            limit,
          });
          if (!recent.ok) return helperFailure(recent);
          const messages = MacMessagesResults.read_mac_messages.safeParse({
            messages: (Array.isArray(recent.data) ? recent.data : []).map((entry: Fields) => {
              const room = entry?.chat as Fields;
              return {
                ...entry,
                from: cut(entry?.from),
                service: cut(entry?.service),
                chat: { ...room, name: cut(room?.name) },
              };
            }),
          });
          if (!messages.success) return unreadable(operation.action);
          return { status: "ok", data: messages.data };
        },
      };
    }

    const { chat: id, text } = operation.input;
    const target = await chat(helper, id, operation.action);
    if ("status" in target) return target;
    // A chat's roster can change after approval. Only a single participant can be
    // addressed directly. Joiners are part of ordinary emoji and script shaping.
    const [recipient] = target.people;
    if (target.people.length !== 1 || !recipient || oneLine(recipient) !== recipient)
      return UNAVAILABLE;
    if (/[\p{Cc}\p{Cf}]/u.test(text.replace(/[\n\r\t\u200c\u200d]/gu, ""))) return UNAVAILABLE;
    if (text.length > CONFIRMABLE_CHARS || text.split(/\r\n|\r|\n/).length > CONFIRMABLE_LINES)
      return UNAVAILABLE;
    return {
      perform: async () => {
        // Each text goes out under the person's own name, so each one is theirs to approve.
        if (!(await confirmSend(recipient, text))) return CANCELLED;
        const sent = await helper("send", { chat: id, text, recipient });
        return sent.ok ? { status: "ok", data: { chat: id } } : helperFailure(sent, true);
      },
    };
  },
};
