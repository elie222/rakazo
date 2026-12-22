import type { ConnectorTool } from "@rakazo/adapter-kit";
import { NotesActions } from "@rakazo/contracts";
import * as z from "zod";

const descriptions: Record<keyof typeof NotesActions, string> = {
  search_notes:
    "Search the owner's Notes app on their Mac for notes whose title or text contains the query. Works only in a private chat sent from the desktop app on a Mac.",
  read_note: "Read one note's plain text from the owner's Mac. Use an id returned by search_notes.",
  create_note:
    "Create a plain-text note in the default folder of the owner's Notes app on their Mac. If the result is uncertain, search before trying again.",
};

export const personalNotesTools: ConnectorTool[] = Object.entries(NotesActions).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof NotesActions],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    readOnly: name !== "create_note",
  }),
);
