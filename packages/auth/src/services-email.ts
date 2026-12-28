import type { TransactionalEmail } from "@rakazo/adapter-kit";
import { emailText, greeting, unsubscribeHeaders } from "./email.js";
import { emailCopy } from "./email-copy/deployment-copy.js";

/**
 * Checks in a few days after sign-up, points to a few guides and offers help from people. Plain
 * text with no HTML part, so it reads like a note one person typed to another. The guide links are
 * part of the copy.
 */
export async function servicesEmail(
  user: { email: string; name: string },
  links: { unsubscribeUrl: string },
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  const copy = emailCopy("services", locale);
  return {
    to: user.email,
    subject: copy("subject"),
    text: [
      greeting(say, user.name),
      copy("intro"),
      copy("guides"),
      copy("help"),
      copy("signature"),
      `${say("Unsubscribe")}: ${links.unsubscribeUrl}`,
    ].join("\n\n"),
    headers: unsubscribeHeaders(links.unsubscribeUrl),
  };
}
