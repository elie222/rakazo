import { describe, expect, it } from "vitest";
import {
  buildCrossSpaceHandoffDraft,
  CROSS_SPACE_HANDOFF_MAX_TEXT_LENGTH,
  crossSpaceHandoffConfirmationMatches,
} from "./cross-space-handoff.js";

const base = {
  trigger: "user",
  sourceSpaceId: "space-private",
  targetSpaceId: "space-team",
  targetBotId: "bot-team",
  text: "Prepare the Q4 summary.",
};

describe("buildCrossSpaceHandoffDraft", () => {
  it("builds a text-only draft with allowAlways fixed to false", () => {
    expect(buildCrossSpaceHandoffDraft({ ...base, text: "  Prepare the Q4 summary.  " })).toEqual({
      ok: true,
      draft: {
        sourceSpaceId: "space-private",
        targetSpaceId: "space-team",
        targetBotId: "bot-team",
        text: "Prepare the Q4 summary.",
        allowAlways: false,
      },
    });
  });

  it("refuses unattended runs (routines, webhooks, bot messages)", () => {
    for (const trigger of ["routine", "webhook", "bot_message"]) {
      expect(buildCrossSpaceHandoffDraft({ ...base, trigger })).toEqual({
        ok: false,
        error: "unattended_run",
      });
    }
  });

  it("refuses same-space targets and non-text payloads", () => {
    expect(buildCrossSpaceHandoffDraft({ ...base, targetSpaceId: "space-private" })).toEqual({
      ok: false,
      error: "same_space",
    });
    expect(buildCrossSpaceHandoffDraft({ ...base, attachmentIds: ["att-1"] })).toEqual({
      ok: false,
      error: "non_text_payload_forbidden",
    });
    expect(buildCrossSpaceHandoffDraft({ ...base, includeHistory: true })).toEqual({
      ok: false,
      error: "non_text_payload_forbidden",
    });
    expect(buildCrossSpaceHandoffDraft({ ...base, includeMemory: true })).toEqual({
      ok: false,
      error: "non_text_payload_forbidden",
    });
  });

  it("enforces non-empty text within the maximum length", () => {
    expect(buildCrossSpaceHandoffDraft({ ...base, text: "   " })).toEqual({
      ok: false,
      error: "empty_text",
    });
    expect(
      buildCrossSpaceHandoffDraft({
        ...base,
        text: "x".repeat(CROSS_SPACE_HANDOFF_MAX_TEXT_LENGTH + 1),
      }),
    ).toEqual({
      ok: false,
      error: "text_too_long",
    });
  });
});

describe("crossSpaceHandoffConfirmationMatches", () => {
  it("requires exact trimmed text match and rejects empty text", () => {
    expect(crossSpaceHandoffConfirmationMatches("Send invoice", " Send invoice ")).toBe(true);
    expect(crossSpaceHandoffConfirmationMatches("Send invoice", "Send invoices")).toBe(false);
    expect(crossSpaceHandoffConfirmationMatches("", "")).toBe(false);
  });
});
