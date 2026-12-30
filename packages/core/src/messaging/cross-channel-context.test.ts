import { describe, expect, it } from "vitest";
import {
  canSendWhatsAppFreeform,
  resolveCrossChannelContextPolicy,
  WHATSAPP_SESSION_WINDOW_MS,
} from "./cross-channel-context.js";

describe("cross-channel context helpers", () => {
  it("allows WhatsApp freeform replies only within the 24-hour customer window", () => {
    const base = 1_700_000_000_000;
    expect(
      canSendWhatsAppFreeform({
        lastUserMessageAtMs: base,
        nowMs: base + WHATSAPP_SESSION_WINDOW_MS - 1,
      }),
    ).toBe(true);
    expect(
      canSendWhatsAppFreeform({
        lastUserMessageAtMs: base,
        nowMs: base + WHATSAPP_SESSION_WINDOW_MS,
      }),
    ).toBe(false);
    expect(canSendWhatsAppFreeform({ lastUserMessageAtMs: null, nowMs: base })).toBe(false);
  });

  it("shares memory across DMs for the same user and bot without leaking into groups", () => {
    expect(
      resolveCrossChannelContextPolicy({
        sourceKind: "dm",
        targetKind: "dm",
        sameUser: true,
        sameBot: true,
      }),
    ).toEqual({ shareMemory: true, shareTranscript: false });

    expect(
      resolveCrossChannelContextPolicy({
        sourceKind: "dm",
        targetKind: "group",
        sameUser: true,
        sameBot: true,
      }),
    ).toEqual({ shareMemory: false, shareTranscript: false });

    expect(
      resolveCrossChannelContextPolicy({
        sourceKind: "dm",
        targetKind: "dm",
        sameUser: false,
        sameBot: true,
      }),
    ).toEqual({ shareMemory: false, shareTranscript: false });

    expect(
      resolveCrossChannelContextPolicy({
        sourceKind: "group",
        targetKind: "group",
        sameUser: true,
        sameBot: true,
        sameChat: true,
      }),
    ).toEqual({ shareMemory: true, shareTranscript: true });
  });
});
