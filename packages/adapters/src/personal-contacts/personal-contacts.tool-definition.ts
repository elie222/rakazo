import type { ConnectorTool } from "@rakazo/adapter-kit";
import { ContactsActions } from "@rakazo/contracts";
import * as z from "zod";

const descriptions: Record<keyof typeof ContactsActions, string> = {
  search_contacts:
    "Search the owner's contacts on their Mac by name, email address or phone number. Returns each match's name, organization, email addresses and phone numbers.",
};

export const personalContactsTools: ConnectorTool[] = Object.entries(ContactsActions).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as keyof typeof ContactsActions],
    inputSchema: z.toJSONSchema(schema, { io: "input" }),
    readOnly: true,
  }),
);
