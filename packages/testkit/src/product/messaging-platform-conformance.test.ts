import { createEmulatedSendbluePlatform, SendBlueEmulator } from "@rakazo/adapters";
import type { MessagingPlatformHarness } from "./messaging-platform-conformance.js";
import { describeMessagingPlatformConformance } from "./messaging-platform-conformance.js";

describeMessagingPlatformConformance("sendblue", (): MessagingPlatformHarness => {
  const emulator = new SendBlueEmulator();
  return {
    platform: createEmulatedSendbluePlatform(emulator),
    inbound: ({ from, text, handle }) =>
      emulator.buildInboundRequest({
        fromNumber: from,
        content: text,
        ...(handle ? { handle } : {}),
      }),
    forged: ({ from, text }) => {
      const request = emulator.buildInboundRequest({ fromNumber: from, content: text });
      const headers = new Headers(request.headers);
      headers.set("sb-signing-secret", "wrong-secret");
      return new Request(request, { headers });
    },
    ownEcho: () => emulator.buildStatusRequest({ handle: "echo-1", status: "SENT" }),
    sentTexts: () => emulator.sent.map((s) => s.body),
    // The Sendblue SDK does not retry (the outbox owns retries), so each failure is one request.
    failNextSends: (count) => emulator.failNextSends(count),
  };
});
