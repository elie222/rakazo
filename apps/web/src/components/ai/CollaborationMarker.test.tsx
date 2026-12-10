import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EventMarker } from "./CollaborationMarker";

describe("event transcript markers", () => {
  it("gives an event marker one target for the event and one for each bot", () => {
    i18n.load("en", {});
    i18n.activate("en");
    const peer = (id: string) => ({ id, name: id, color: "#14B8A6" });
    const marker = (count: number) =>
      renderToString(
        <I18nProvider i18n={i18n}>
          <EventMarker
            direction="sent"
            topic="server.disk.measured"
            peers={["Logger", "Reporter", "Pager", "Auditor"].slice(0, count).map(peer)}
            onOpenEvent={() => undefined}
            onOpenPeer={() => undefined}
          />
        </I18nProvider>,
      );
    const two = marker(2);
    expect(two).toContain('data-testid="event-receipt-event"');
    expect(two).toContain("Sent server.disk.measured");
    expect(two.match(/data-testid="event-receipt-peer"/g)).toHaveLength(2);
    expect(two).toContain(" and ");
    expect(two).toContain('title="Conversation with Reporter"');
    // Past three bots, the rest fold into one link to the event.
    const four = marker(4);
    expect(four.match(/data-testid="event-receipt-peer"/g)).toHaveLength(2);
    expect(four).toContain("2 more");
  });
});
