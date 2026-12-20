import { MAIL_TEXT_MAX, MailOperation } from "@rakazo/contracts";
import { t } from "../i18n.js";
import type { RunScript } from "./app-script.js";
import { appScript, result } from "./app-script.js";
import type { MacAppHandler } from "./mac-apps.js";
import { helperFailure, oneLine, previewField, UNAVAILABLE } from "./mac-apps.js";
import { MAIL_SCRIPT } from "./mail-script.js";

const SEARCH_LIMIT = 10;
const mailboxLabel = (box: "inbox" | "sent") => (box === "sent" ? t("Sent") : t("Inbox"));
/**
 * The Mac's Mail app, reached by scripting it. Every request is confirmed on the Mac first, and a
 * draft only opens for the person to send: nothing here sends mail.
 */
export function createMailHandler(run: RunScript): MacAppHandler {
  return {
    async prepare(input, { confirm, signal }) {
      const parsed = MailOperation.safeParse(input);
      if (!parsed.success) return { status: "unavailable" };
      const operation = parsed.data;

      if (operation.action === "read_mac_mail") {
        const target = { ...operation.input, mailbox: operation.input.mailbox ?? "inbox" };
        // Also where macOS asks for Automation access the first time.
        const summary = await run({ action: "summary", signal, input: target });
        if (!summary.ok) return helperFailure(summary);
        const { subject, from, account, localId, accountId } = (summary.data ?? {}) as Record<
          string,
          unknown
        >;
        const accountName = oneLine(account);
        if (
          !Number.isSafeInteger(localId) ||
          typeof accountId !== "string" ||
          !accountId ||
          !accountName
        )
          return UNAVAILABLE;
        if (
          !(await confirm({
            title: t("Read email?"),
            detail: [accountName, mailboxLabel(target.mailbox), oneLine(subject), oneLine(from)]
              .filter(Boolean)
              .join("\n"),
            action: t("Allow"),
          }))
        )
          return { status: "cancelled" };
        return {
          perform: async () =>
            result(
              "read_mac_mail",
              await run({
                action: "read_mac_mail",
                input: { ...target, localId, accountId, max: MAIL_TEXT_MAX },
              }),
            ),
        };
      }

      const access = await run({ action: "access", signal });
      if (!access.ok) return helperFailure(access);

      if (operation.action === "search_mac_mail") {
        const search = {
          ...operation.input,
          mailbox: operation.input.mailbox ?? "inbox",
          limit: operation.input.limit ?? SEARCH_LIMIT,
        };
        if (
          !(await confirm({
            title: t("Search Mail?"),
            detail: [mailboxLabel(search.mailbox), previewField(search.query)].join("\n"),
            action: t("Allow"),
          }))
        )
          return { status: "cancelled" };
        return {
          perform: async () =>
            result("search_mac_mail", await run({ action: "search_mac_mail", input: search })),
        };
      }

      const { to, cc, subject, text } = operation.input;
      const recipients = [
        t("To: {addresses}", { addresses: to.join(", ") }),
        cc?.length && t("Cc: {addresses}", { addresses: cc.join(", ") }),
      ]
        .filter(Boolean)
        .join("\n");
      if (
        !(await confirm({
          title: t("Create email draft?"),
          detail: [recipients, previewField(subject), previewField(text)]
            .filter(Boolean)
            .join("\n\n"),
          action: t("Create"),
        }))
      )
        return { status: "cancelled" };
      return {
        perform: async () =>
          result(
            "draft_mac_mail",
            await run({ action: "draft_mac_mail", input: operation.input }),
            true,
          ),
      };
    },
  };
}

export const mailHandler = createMailHandler(appScript("mail", MAIL_SCRIPT));
