import type { ThreadMessage } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { peerConversations, peerMessagesFrom } from "./peer-messages.js";

function message(id: string, createdAt: string, blocks: ThreadMessage["blocks"]): ThreadMessage {
  return { id, threadId: "t_1", seq: 1, role: "bot", blocks, createdAt };
}

const sentToAnalyst = message("m_1", "2026-08-25T10:00:00.000Z", [
  { kind: "bot_message_sent", toBotId: "b_2", toBotName: "Analyst", text: "chart q3" },
]);
const replyFromAnalyst = message("m_2", "2026-08-25T10:01:00.000Z", [
  { kind: "bot_message_received", fromBotId: "b_2", fromBotName: "Analyst", text: "done" },
]);
const plainText = message("m_3", "2026-08-25T10:02:00.000Z", [{ kind: "text", text: "hello" }]);

describe("peer conversations", () => {
  const messages = [sentToAnalyst, replyFromAnalyst, plainText];

  it("reads both directions out of the thread", () => {
    expect(peerMessagesFrom(messages)).toEqual([
      expect.objectContaining({ direction: "sent", peerBotName: "Analyst", text: "chart q3" }),
      expect.objectContaining({ direction: "received", peerBotName: "Analyst", text: "done" }),
    ]);
  });

  it("groups an exchange with one peer into a single conversation", () => {
    const conversations = peerConversations(messages);
    expect(conversations).toHaveLength(1);
    expect(conversations[0]?.peerBotName).toBe("Analyst");
    expect(conversations[0]?.messages).toHaveLength(2);
    expect(conversations[0]?.lastText).toBe("done");
  });

  it("orders conversations by most recent activity", () => {
    const older = message("m_0", "2026-08-24T09:00:00.000Z", [
      { kind: "bot_message_sent", toBotId: "b_3", toBotName: "Scout", text: "look into it" },
    ]);
    expect(peerConversations([older, ...messages]).map((c) => c.peerBotName)).toEqual([
      "Analyst",
      "Scout",
    ]);
  });

  it("finds nothing in a thread with no peer traffic", () => {
    expect(peerConversations([plainText])).toEqual([]);
  });
});

describe("events in peer conversations", () => {
  const sentEvent = message("m_e1", "2026-08-25T10:00:30.000Z", [
    {
      kind: "bot_event_sent",
      eventId: "ev_1",
      event: "ops.server.disk.measured",
      toBots: [
        { botId: "b_2", botName: "Analyst" },
        { botId: "b_4", botName: "Archivist" },
      ],
    },
  ]);
  const receivedEvent = message("m_e2", "2026-08-25T10:03:00.000Z", [
    {
      kind: "bot_event_received",
      eventId: "ev_2",
      event: "analyst.report.disk.written",
      fromBotId: "b_2",
      fromBotName: "Analyst",
    },
  ]);

  it("puts one sent event in the history with each bot it woke, in time order", () => {
    const conversations = peerConversations([sentToAnalyst, sentEvent, replyFromAnalyst]);
    const analyst = conversations.find((c) => c.peerBotId === "b_2");
    expect(analyst?.messages.map((m) => m.event?.eventId ?? m.text)).toEqual([
      "chart q3",
      "ev_1",
      "done",
    ]);
    expect(conversations.find((c) => c.peerBotId === "b_4")?.messages).toEqual([
      expect.objectContaining({
        direction: "sent",
        event: { eventId: "ev_1", event: "ops.server.disk.measured" },
      }),
    ]);
  });

  it("gives a pair that only exchanged events its own history", () => {
    expect(peerConversations([receivedEvent])).toEqual([
      expect.objectContaining({
        peerBotId: "b_2",
        messages: [
          expect.objectContaining({
            direction: "received",
            event: expect.objectContaining({ eventId: "ev_2" }),
          }),
        ],
      }),
    ]);
  });
});
