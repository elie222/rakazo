import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { emailText, greeting, unsubscribeHeaders } from "./email.js";
import { emailCopy } from "./email-copy/deployment-copy.js";
import type { NOTE_COPY_KEYS } from "./email-copy/email-keys.js";

/**
 * The template of an email that reads like a note one person typed to another: plain text with no
 * HTML part. Its links are part of the copy.
 */
export function noteEmail(id: keyof typeof NOTE_COPY_KEYS) {
  return async (
    user: { email: string; name: string },
    links: { unsubscribeUrl: string },
    locale = "en",
  ): Promise<TransactionalEmail> => {
    const say = emailText(locale);
    const copy = emailCopy(id, locale);
    return {
      to: user.email,
      subject: copy("subject"),
      text: [
        greeting(say, user.name),
        copy("body"),
        copy("signature"),
        `${say("Unsubscribe")}: ${links.unsubscribeUrl}`,
      ].join("\n\n"),
      headers: unsubscribeHeaders(links.unsubscribeUrl),
    };
  };
}
