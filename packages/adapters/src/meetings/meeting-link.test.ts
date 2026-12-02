import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { parseMeetingUrl } from "./meeting-link.js";

/** A link a person pasted, the platform it belongs to, and the link the bot joins. */
const accepted: [input: string, platform: string, url: string][] = [
  ["https://meet.google.com/abc-defg-hij", "google_meet", "https://meet.google.com/abc-defg-hij"],
  [
    "  https://meet.google.com/ABC-DEFG-HIJ/ ",
    "google_meet",
    "https://meet.google.com/abc-defg-hij",
  ],
  [
    "https://us02web.zoom.us/j/12345678901?pwd=s3cret",
    "zoom",
    "https://us02web.zoom.us/j/12345678901?pwd=s3cret",
  ],
  // The browser's join route is the same meeting as the /j/ one, so the bot joins the /j/ link.
  ["https://zoom.us/wc/join/123456789", "zoom", "https://zoom.us/j/123456789"],
  [
    "https://teams.microsoft.com/meet/123456789012?p=abc",
    "microsoft_teams",
    "https://teams.microsoft.com/meet/123456789012?p=abc",
  ],
  [
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ABC%40thread.v2/0?context=xyz",
    "microsoft_teams",
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_ABC%40thread.v2/0?context=xyz",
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
  "https://meet.example.com/abc-defg-hij",
  "https://meet.google.com/abc-defg",
  "https://zoom.us/j/12345",
  "https://zoom.us/j/123456789012",
  "https://notzoom.us/j/12345678901",
  "https://teams.microsoft.com/meet/12345678",
  "https://teams.microsoft.com/l/meetup-join/19:meeting_ABC@thread.v1/0",
  "",
];

describe("meeting links", () => {
  it.each(accepted)("reads %s as a %s meeting", (input, platform, url) => {
    expect(parseMeetingUrl(input)).toMatchObject({ platform, url });
  });

  it.each(refused)("refuses %s", (input) => {
    expect(() => parseMeetingUrl(input)).toThrow(ClientError);
  });

  it("names the platforms a person can paste", () => {
    expect(() => parseMeetingUrl("https://example.com/meet")).toThrow(/Google Meet/);
  });
});
