import type { TransactionalEmail, TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { EmailRecipientRejectedError } from "@rakazo/adapter-kit";
import { APIError } from "better-auth/api";
import type { EmailLocaleOf } from "./email.js";

/**
 * Guards an email-based confirmation endpoint so password accounts use their password instead,
 * lets the caller store its verification record, sends the localized email, and maps recipient
 * rejections to a 400 error.
 */
export async function sendPasswordlessSessionEmail(options: {
  email: TransactionalEmailProvider | undefined;
  emailLocaleOf: EmailLocaleOf;
  headers: Headers | undefined;
  userId: string;
  findCredentialAccount: (userId: string) => Promise<{ password?: string | null } | null>;
  unavailable: { message: string; code: string };
  prepare: () => Promise<(locale: string) => Promise<TransactionalEmail>>;
}): Promise<void> {
  if (!options.email || (await options.findCredentialAccount(options.userId))?.password) {
    throw new APIError("BAD_REQUEST", options.unavailable);
  }
  const buildEmail = await options.prepare();
  const locale = await options.emailLocaleOf({ id: options.userId }, options.headers);
  try {
    await options.email.send(await buildEmail(locale));
  } catch (error) {
    if (error instanceof EmailRecipientRejectedError) {
      throw new APIError("BAD_REQUEST", {
        message: "Could not deliver email to this address.",
      });
    }
    throw error;
  }
}
