import * as z from "zod";

const label = z.string().max(512);

export const ContactsActions = {
  search_contacts: z.strictObject({ query: z.string().trim().min(1).max(200) }),
};

export const ContactsOperation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("search_contacts"), input: ContactsActions.search_contacts }),
]);
export type ContactsOperation = z.infer<typeof ContactsOperation>;

export const CONTACTS_SEARCH_LIMIT = 25;

export const ContactInfo = z.object({
  id: z.string().min(1).max(512),
  name: label,
  organization: label.optional(),
  emails: z.array(label).max(20),
  phones: z.array(label).max(20),
});
export type ContactInfo = z.infer<typeof ContactInfo>;

export const ContactsResults = {
  search_contacts: z.object({
    contacts: z.array(ContactInfo).max(CONTACTS_SEARCH_LIMIT),
    truncated: z.boolean().optional(),
  }),
};
