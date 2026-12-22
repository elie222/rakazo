import { expect, it } from "vitest";
import { INBOUND_EMAIL_TEXT_MAX_CHARS, inboundEmailBodyText } from "./inbound-email-text.js";

it("keeps forwarded text well formed when signature removal exposes the scan boundary", async () => {
  const start = "Review\n-- \n";
  const forward = "\nBegin forwarded message:\nDue ";
  const padding = "x".repeat(INBOUND_EMAIL_TEXT_MAX_CHARS * 10 - start.length - forward.length - 1);
  const body = await inboundEmailBodyText(`${start}${padding}${forward}😀`, undefined);

  expect(body.modelText).toBe("Review\nBegin forwarded message:\nDue");
});

it("keeps HTML text well formed when the scan ends inside an emoji", async () => {
  const start = '<div class="gmail_signature">';
  const end = "</div><p>Review ";
  const padding = "x".repeat(INBOUND_EMAIL_TEXT_MAX_CHARS * 10 - start.length - end.length - 1);
  const body = await inboundEmailBodyText(undefined, `${start}${padding}${end}😀</p>`);

  expect(body.modelText).toBe("Review\n[…]");
  expect(body.wholeText.slice(-10)).toBe("Review\n[…]");
});
