import type { Ticket, TicketPriority, TicketStatus } from "@rakazo/contracts";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { chatName } from "../inbox/inbox.ts";
import { isGone } from "../pages/pages.ts";

type Card = Result<"boardTickets">["tickets"][number];
type Shown = Result<"ticketShown">;

const GONE: Shown = {
  read: true,
  gone: true,
  canArchive: false,
  archived: false,
  id: "",
  ref: "",
  title: "",
  description: "",
  status: "",
  priority: "",
  owner: "",
  comments: [],
};

function card(ticket: Ticket): Card {
  return {
    id: ticket.id,
    ref: ticket.ref,
    title: ticket.title,
    status: ticket.status,
    priority: ticket.priority,
    owner: ticket.assigneeBotId ? chatName(ticket.assigneeBotId) : "",
    canArchive: ticket.archivedAt !== undefined,
  };
}

export const boardSources: Pick<
  Sources,
  | "boardOn"
  | "boardTickets"
  | "ticketShown"
  | "createTicket"
  | "saveTicketText"
  | "changeTicket"
  | "archiveTicket"
  | "commentTicket"
> = {
  boardOn: async (_args, store) => {
    const me = await rpc(store, "me", {}, { space: null });
    return { on: (me.labs ?? []).includes("board") };
  },

  // The bot names ride along so a rename or another Space reads the owners again.
  boardTickets: async ([_revision, _names, archived], store) => {
    const scope = archived ? "archived" : "board";
    const { tickets } = await rpc(store, "tickets/list", { scope });
    // Older servers return the active board for either scope and omit the archive field.
    const legacy = archived && tickets.every((ticket) => ticket.archivedAt === undefined);
    return { read: true, tickets: legacy ? [] : tickets.map(card) };
  },

  ticketShown: async ([ticketId, _revision, _names], store) => {
    if (!ticketId) return GONE;
    try {
      const [ticket, comments] = await Promise.all([
        rpc(store, "tickets/get", { id: ticketId }),
        rpc(store, "tickets/comments", { ticketId }),
      ]);
      return {
        read: true,
        gone: false,
        canArchive: ticket.archivedAt !== undefined,
        archived: Boolean(ticket.archivedAt),
        id: ticket.id,
        ref: ticket.ref,
        title: ticket.title,
        description: ticket.description ?? "",
        status: ticket.status,
        priority: ticket.priority,
        owner: ticket.assigneeBotId ?? "",
        comments: comments.map((c) => ({
          id: c.id,
          author: c.authorName ?? (c.authorBotId ? chatName(c.authorBotId) : ""),
          body: c.body,
          at: Date.parse(c.createdAt),
        })),
      };
    } catch (error) {
      if (isGone(error)) return GONE;
      throw error;
    }
  },

  createTicket: ([title, description, owner, level], store) =>
    reply(async () => {
      if (!title.trim()) throw new Refusal("Enter a title.");
      if (!owner) throw new Refusal("Choose an owner.");
      await rpc(store, "tickets/create", {
        title: title.trim(),
        description,
        assigneeBotId: owner,
        priority: level as TicketPriority,
      });
    }),

  saveTicketText: ([id, title, description], store) =>
    reply(async () => {
      if (!title.trim()) throw new Refusal("Enter a title.");
      await rpc(store, "tickets/update", { id, title: title.trim(), description });
    }),

  changeTicket: ([id, field, value], store) =>
    reply(async () => {
      if (field === "owner") await rpc(store, "tickets/update", { id, assigneeBotId: value });
      else if (field === "priority")
        await rpc(store, "tickets/update", { id, priority: value as TicketPriority });
      else await rpc(store, "tickets/move", { id, status: value as TicketStatus });
    }),

  archiveTicket: ([id, archived], store) =>
    reply(async () => {
      await rpc(store, "tickets/update", { id, archived });
    }),

  commentTicket: ([ticketId, body], store) =>
    reply(async () => {
      if (!body.trim()) throw new Refusal("Write a comment.");
      await rpc(store, "tickets/comment", { ticketId, body: body.trim() });
    }),
};
