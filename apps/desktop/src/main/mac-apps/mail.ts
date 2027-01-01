import { MAIL_TEXT_MAX, MailOperation } from "@rakazo/contracts";
import type { RunScript } from "./app-script.js";
import { appScript, result } from "./app-script.js";
import type { MacAppHandler } from "./mac-apps.js";
import { helperFailure, oneLine, UNAVAILABLE } from "./mac-apps.js";
import { MAIL_SCRIPT } from "./mail-script.js";

const SEARCH_LIMIT = 10;
/**
 * The Mac's Mail app, reached by scripting it. A draft only opens for the person to send: nothing
 * here sends mail.
 */
export function createMailHandler(run: RunScript): MacAppHandler {
  return {
    async prepare(input, { signal }) {
      const parsed = MailOperation.safeParse(input);
      if (!parsed.success) return { status: "unavailable" };
      const operation = parsed.data;

      if (operation.action === "read_mac_mail") {
        const target = { ...operation.input, mailbox: operation.input.mailbox ?? "inbox" };
        // Also where macOS asks for Automation access the first time.
        const summary = await run({ action: "summary", signal, input: target });
        if (!summary.ok) return helperFailure(summary);
        const { account, localId, accountId } = (summary.data ?? {}) as Record<string, unknown>;
        const accountName = oneLine(account);
        if (
          !Number.isSafeInteger(localId) ||
          typeof accountId !== "string" ||
          !accountId ||
          !accountName
        )
          return UNAVAILABLE;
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
        return {
          perform: async () =>
            result("search_mac_mail", await run({ action: "search_mac_mail", input: search })),
        };
      }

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
