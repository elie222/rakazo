import { CONTACTS_SEARCH_LIMIT, ContactInfo, ContactsOperation } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { MacAppHandler } from "./mac-apps.js";
import { helperFailure, previewField, UNAVAILABLE } from "./mac-apps.js";

/** The people in the Mac's Contacts app, read only: names, organizations, emails and phones. */
export const contactsHandler: MacAppHandler = {
  async prepare(input, { helper, confirm }) {
    const parsed = ContactsOperation.safeParse(input);
    if (!parsed.success) return UNAVAILABLE;
    const { query } = parsed.data.input;

    const access = await helper("access");
    if (!access.ok) return helperFailure(access);
    if (
      !(await confirm({
        title: t("Search contacts?"),
        detail: previewField(query),
        action: t("Allow"),
      }))
    )
      return { status: "cancelled" };
    return {
      perform: async () => {
        const found = await helper("search", { query, limit: CONTACTS_SEARCH_LIMIT + 1 });
        if (!found.ok) return helperFailure(found);
        const entries = Array.isArray(found.data) ? found.data : [];
        const contacts = entries.flatMap((entry) => {
          const contact = ContactInfo.safeParse(entry);
          return contact.success ? [contact.data] : [];
        });
        return {
          status: "ok",
          data: {
            contacts: contacts.slice(0, CONTACTS_SEARCH_LIMIT),
            truncated: entries.length > CONTACTS_SEARCH_LIMIT,
          },
        };
      },
    };
  },
};
