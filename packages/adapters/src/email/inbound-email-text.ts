import { sliceWellFormed } from "@rakazo/core";
import { htmlTextWithOmissions } from "../providers/web/keyless-http/keyless-http-web.js";

export const INBOUND_EMAIL_TEXT_MAX_CHARS = 20_000;
const MAX_BODY_SCAN_CHARS = INBOUND_EMAIL_TEXT_MAX_CHARS * 10;
const SIGNATURE_SELECTOR =
  ".gmail_signature, .gmail_signature_prefix, [data-smartmail='gmail_signature'], [id='Signature'], [id='signature']";

function limitBody(text: string, max = INBOUND_EMAIL_TEXT_MAX_CHARS): string {
  return text.length > max ? `${sliceWellFormed(text, max)}\n[…]` : text;
}

export async function inboundEmailBodyText(
  plainText: string | undefined,
  rawHtml: string | undefined,
): Promise<{ keyText: string; text: string; wholeText: string; modelText: string }> {
  const plain = plainText?.trim() ?? "";
  const plainForPrompt = cleanPlainText(sliceWellFormed(plain, MAX_BODY_SCAN_CHARS));
  if (rawHtml) {
    const { originalText, text, filteredText } = await htmlTextWithOmissions(
      sliceWellFormed(rawHtml, MAX_BODY_SCAN_CHARS),
      SIGNATURE_SELECTOR,
    );
    if (filteredText || !plain) {
      const cut = rawHtml.length > MAX_BODY_SCAN_CHARS ? "\n[…]" : "";
      const wholeText = text + cut;
      const htmlForPrompt = filteredText + cut;
      // Hidden text from a stylesheet can consume the first prompt without helping the bot.
      const completePlainTextFits =
        plain.length <= MAX_BODY_SCAN_CHARS &&
        plainForPrompt.length > 0 &&
        plainForPrompt.length <= INBOUND_EMAIL_TEXT_MAX_CHARS;
      const htmlWasCut = cut !== "" || htmlForPrompt.length > INBOUND_EMAIL_TEXT_MAX_CHARS;
      return {
        // Relays can retry a message stored by the plain-text-first parser.
        keyText: limitBody(plain || originalText),
        text: limitBody(wholeText),
        wholeText,
        modelText: completePlainTextFits && htmlWasCut ? plainForPrompt : limitBody(htmlForPrompt),
      };
    }
  }
  const text = limitBody(plain);
  return {
    keyText: text,
    text,
    wholeText: limitBody(plain, MAX_BODY_SCAN_CHARS),
    modelText: limitBody(plainForPrompt),
  };
}

function cleanPlainText(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  // A forwarded body can be the whole reason the mail reached the bot. Keep it even when
  // a signature comes before it or its lines are prefixed as a quote.
  const forward = lines.findIndex((line) =>
    /^(?:-+ Forwarded message -+|Begin forwarded message:|[-_]+ Original Message [-_]+)$/i.test(
      line.trim(),
    ),
  );
  const signature = lines.indexOf("-- ");
  if (signature > 0 && (forward === -1 || signature < forward)) {
    return [...lines.slice(0, signature), ...(forward === -1 ? [] : lines.slice(forward))]
      .join("\n")
      .trim();
  }

  // Strip only a trailing quoted reply with an attribution and a reply of its own above it.
  const lastUnquoted = lines.findLastIndex((line) => {
    const value = line.trim();
    return value.length > 0 && !value.startsWith(">");
  });
  if (
    forward === -1 &&
    lastUnquoted > 0 &&
    /^On .+ wrote:$/i.test(lines[lastUnquoted]?.trim() ?? "") &&
    lines.slice(lastUnquoted + 1).some((line) => line.trimStart().startsWith(">"))
  ) {
    return lines.slice(0, lastUnquoted).join("\n").trim();
  }
  return text.trim();
}
