import * as z from "zod";

/** The Mac's own Messages app, not the hosted texting link a bot answers on its own number. */
const ChatId = z.string().min(1).max(512);
const label = z.string().max(512);
export const MAC_MESSAGE_MAX_LENGTH = 4_000;

export const MacMessagesActions = {
  read_mac_messages: z.strictObject({
    chat: ChatId.optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  send_mac_message: z.strictObject({
    chat: ChatId,
    text: z.string().trim().min(1).max(MAC_MESSAGE_MAX_LENGTH),
  }),
};

export const MacMessagesOperation = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("read_mac_messages"),
    input: MacMessagesActions.read_mac_messages,
  }),
  z.strictObject({
    action: z.literal("send_mac_message"),
    input: MacMessagesActions.send_mac_message,
  }),
]);
export type MacMessagesOperation = z.infer<typeof MacMessagesOperation>;

export const MacMessage = z.object({
  id: label,
  chat: z.object({ id: ChatId, name: label }),
  /** "me" for the owner's own messages, otherwise the sender's phone number or email. */
  from: label,
  text: z.string().max(MAC_MESSAGE_MAX_LENGTH),
  service: label,
  sentAt: z.iso.datetime({ offset: true }).optional(),
});
export type MacMessage = z.infer<typeof MacMessage>;

/** A chat as the owner sees it on their Mac before a bot reads or sends there. */
export const MacMessagesChat = z.object({
  id: ChatId,
  name: label,
  people: z.array(label).max(100),
});
export type MacMessagesChat = z.infer<typeof MacMessagesChat>;

export const MacMessagesResults = {
  read_mac_messages: z.object({ messages: z.array(MacMessage).max(50) }),
  send_mac_message: z.object({ chat: ChatId }),
};
