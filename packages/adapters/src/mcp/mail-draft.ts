import { gmailOutgoingDraft } from "../providers/integration/gmail/gmail-mail.js";
import {
  confirmationHash,
  nylasOutgoingDraft,
  refreshEditedConfirmation,
} from "../providers/integration/nylas/nylas-mail.js";
import { outlookOutgoingDraft } from "../providers/integration/outlook/outlook-mail.js";

export { confirmationHash };

/** The email card for a send tool a known mail server already exposes. */
export function mailOutgoingDraft(
  toolName: string,
  endpoint: string | null | undefined,
): ReturnType<typeof gmailOutgoingDraft> {
  return (
    nylasOutgoingDraft(toolName, endpoint) ??
    gmailOutgoingDraft(toolName, endpoint) ??
    outlookOutgoingDraft(toolName, endpoint)
  );
}

/** Lets the mail provider refresh a confirmation after the owner edits the card. */
export function prepareMailSend(
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  endpoint: string | null | undefined,
  toolName: string,
  args: Record<string, unknown>,
  edited: boolean,
): Promise<Record<string, unknown>> {
  return refreshEditedConfirmation(call, endpoint, toolName, args, edited);
}
