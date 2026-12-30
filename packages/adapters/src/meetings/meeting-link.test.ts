import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { parseMeetingUrl } from "./meeting-link.js";

/** A link a person pasted, the platform it belongs to, and the link the bot joins. */
const accepted: [input: string, platform: string, url: string][] = [
  [
    "  https://meet.google.com/ABC-DEFG-HIJ/ ",
    "google_meet",
    "https://meet.google.com/abc-defg-hij",
  ],
  ["https://zoom.us/wc/join/123456789", "zoom", "https://zoom.us/j/123456789"],
  [
    "https://us02web.zoom.us/wc/12345678901/join?pwd=fixture&un=Zml4dHVyZQ",
    "zoom",
    "https://us02web.zoom.us/j/12345678901?pwd=fixture",
  ],
  ["https://app.zoom.us/wc/12345678901/start", "zoom", "https://app.zoom.us/j/12345678901"],
  [
    "https://teams.microsoft.com/meet/123456789",
    "microsoft_teams",
    "https://teams.microsoft.com/meet/123456789",
  ],
  [
    "https://teams.cloud.microsoft/l/meetup-join/19:meeting_ABC@thread.skype/0",
    "microsoft_teams",
    "https://teams.cloud.microsoft/l/meetup-join/19:meeting_ABC@thread.skype/0",
  ],
];

const refused = [
  "http://meet.google.com/abc-defg-hij",
  "https://user:pass@meet.google.com/abc-defg-hij",
  "https://meet.google.com:8443/abc-defg-hij",
  "https://meet.google.com/abc-defg",
  "https://zoom.us/j/12345",
  "https://zoom.us/j/123456789012",
  "https://notzoom.us/j/12345678901",
  "https://zoom.us/wc/12345678901/leave",
  "https://teams.microsoft.com/meet/12345678",
  "https://teams.microsoft.com/l/meetup-join/19:meeting_ABC@thread.v1/0",
];

describe("meeting links", () => {
  it.each(accepted)("reads %s as a %s meeting", (input, platform, url) => {
    expect(parseMeetingUrl(input)).toMatchObject({ platform, url });
  });

  it.each(refused)("refuses %s", (input) => {
    expect(() => parseMeetingUrl(input)).toThrow(ClientError);
  });
});
