import { randomUUID } from "node:crypto";
import type { MeetingCalendarEvent } from "@rakazo/adapter-kit";
import { MeetingCalendarConnectRejected } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { ScheduledMeetingBots } from "./caldav-calendar-provider.js";
import { CalDavCalendarProvider } from "./caldav-calendar-provider.js";
import { CalDavClient } from "./caldav-client.js";

const signal = new AbortController().signal;
const now = new Date("2026-11-18T10:00:00Z");
const origin = "https://caldav.example.test";
const home = `${origin}/123/calendars/`;
const work = `${home}work/`;
const reminders = `${home}tasks/`;
const personal = `${home}personal/`;
const standupUrl = `${work}standup.ics`;
const reviewUrl = `${work}review.ics`;

function ics(...lines: string[]) {
  return ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");
}

const objects = new Map<string, string>([
  [
    standupUrl,
    ics(
      "BEGIN:VEVENT",
      "UID:standup",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261116T090000Z",
      "DTEND:20261116T091500Z",
      "RRULE:FREQ=WEEKLY;BYDAY=MO",
      "SUMMARY:Standup & planning",
      "URL:https://meet.google.com/abc-defg-hij",
      "END:VEVENT",
    ),
  ],
  [
    reviewUrl,
    ics(
      "BEGIN:VEVENT",
      "UID:review",
      "DTSTAMP:20261101T000000Z",
      "DTSTART:20261119T150000Z",
      "DTEND:20261119T160000Z",
      "SUMMARY:Review",
      "ATTENDEE;PARTSTAT=DECLINED:mailto:alias@example.test",
      "LOCATION:https://example.zoom.us/j/123456789",
      "END:VEVENT",
    ),
  ],
]);

/** Escapes like many servers do, including the CR of each line ending. */
function escapeXml(value: string) {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/\r/gu, "&#13;");
}

function multistatus(...responses: string[]) {
  return `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses.join("")}</d:multistatus>`;
}

function response(href: string, props: string) {
  return `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
}

function fakeServer(password = "app-password", username = "me@example.test") {
  const requests: { method: string; url: string }[] = [];
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    const method = init.method ?? "GET";
    requests.push({ method, url: url.href });
    const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    if (new Headers(init.headers).get("authorization") !== expected) {
      return new Response("", { status: 401 });
    }
    const body = String(init.body ?? "");
    if (
      method === "PROPFIND" &&
      url.href === `${origin}/` &&
      body.includes("current-user-principal")
    ) {
      return new Response(
        multistatus(
          response(
            "/",
            "<d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal>",
          ),
        ),
        { status: 207 },
      );
    }
    if (method === "PROPFIND" && url.href === `${origin}/123/principal/`) {
      return new Response(
        multistatus(
          response(
            "/123/principal/",
            "<c:calendar-home-set><d:href>/123/calendars/</d:href></c:calendar-home-set>" +
              (username === "member" && body.includes("calendar-user-address-set")
                ? "<c:calendar-user-address-set><d:href>urn:uuid:member</d:href><d:href>mailto:alias@example.test</d:href></c:calendar-user-address-set>"
                : ""),
          ),
        ),
        { status: 207 },
      );
    }
    if (method === "PROPFIND" && url.href === home) {
      return new Response(
        multistatus(
          response("/123/calendars/", "<d:resourcetype><d:collection/></d:resourcetype>"),
          response(
            "/123/calendars/work/",
            // iCloud style: default namespaces and the components the calendar holds.
            '<resourcetype xmlns="DAV:"><collection/><calendar xmlns="urn:ietf:params:xml:ns:caldav"/></resourcetype><displayname xmlns="DAV:">Work</displayname><supported-calendar-component-set xmlns="urn:ietf:params:xml:ns:caldav"><comp name="VEVENT"/><comp name="VTODO"/></supported-calendar-component-set>',
          ),
          response(
            "/123/calendars/personal/",
            "<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>",
          ),
          response(
            "/123/calendars/tasks/",
            '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>',
          ),
        ),
        { status: 207 },
      );
    }
    if (method === "REPORT" && url.href === personal) {
      // A calendar with nothing in range answers with an empty multistatus.
      return new Response('<?xml version="1.0"?>\n<multistatus xmlns="DAV:"/>', { status: 207 });
    }
    if (method === "REPORT" && url.href === work) {
      expect(body).toContain('start="20261118T100000Z"');
      return new Response(
        multistatus(
          ...[...objects].map(([href, data]) =>
            response(
              new URL(href).pathname,
              `<c:calendar-data>${escapeXml(data)}</c:calendar-data>`,
            ),
          ),
        ),
        { status: 207 },
      );
    }
    if (method === "GET") {
      const data = objects.get(url.href);
      return data ? new Response(data) : new Response("", { status: 404 });
    }
    return new Response("", { status: 400 });
  });
  return { fetch, requests };
}

function setup(password?: string, username?: string) {
  const server = fakeServer(password, username);
  const sealed = new Map<string, string>();
  const bots: ScheduledMeetingBots = {
    schedule: vi.fn(async () => "bot-1"),
    cancel: vi.fn(async () => {}),
  };
  const provider = new CalDavCalendarProvider({
    accounts: { load: async (calendarId) => sealed.get(calendarId) ?? null },
    bots,
    participantProvider: "recall",
    fetch: server.fetch,
    now: () => now,
  });
  return { provider, sealed, bots, ...server };
}

async function connected(username = "me@example.test") {
  const context = setup(undefined, username);
  const calendarId = randomUUID();
  context.sealed.set(
    calendarId,
    await context.provider.verifyAccount(
      { serverUrl: ` ${origin} `, username, password: "app-password" },
      signal,
    ),
  );
  return { ...context, calendarId };
}

async function list(provider: CalDavCalendarProvider, calendarId: string) {
  const events: MeetingCalendarEvent[] = [];
  for await (const event of provider.listEvents(
    calendarId,
    { upcoming: now, startsThrough: new Date("2026-11-30T00:00:00Z") },
    signal,
  )) {
    events.push(event);
  }
  return events.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

describe("CalDavCalendarProvider", () => {
  it.each([
    [origin, home],
    ["https://caldav.icloud.com", "https://p42-caldav.icloud.com/123/calendars/"],
  ] as const)(
    "identifies only the principal's own calendar on %s",
    async (serverUrl, collection) => {
      const account = { serverUrl, username: "me@example.test", password: "app-password" };
      const principal = "/123/principal/";
      const calendar = (name: string, ...owners: string[]) =>
        response(
          `${collection}${name}/`,
          `<d:resourcetype><c:calendar/></d:resourcetype><d:displayname>${name}</d:displayname>` +
            (owners.length
              ? `<d:owner>${owners.map((url) => `<d:href>${url}</d:href>`).join("")}</d:owner>`
              : ""),
        );
      const xml = (...rows: string[]) => new Response(multistatus(...rows), { status: 207 });
      const fetch = async (target: URL) => {
        if (target.pathname === "/") {
          const user = `<d:current-user-principal><d:href>${principal}</d:href></d:current-user-principal>`;
          return xml(response("/", user));
        }
        if (target.pathname === principal) {
          const homes = `<c:calendar-home-set><d:href>${collection}</d:href></c:calendar-home-set>`;
          return xml(response(principal, homes));
        }
        return xml(
          calendar("mine", principal),
          calendar("shared", "/other/"),
          calendar("absent"),
          calendar("ambiguous", principal, "/other/"),
          calendar("unrelated", `https://other.example.test${principal}`),
        );
      };
      const info = await new CalDavClient(account, fetch).discoverAccount(signal);
      const calendars = await new CalDavClient({ ...account, ...info }, fetch).calendars(signal);
      expect(calendars.filter((c) => c.owner === info.principal).map((c) => c.name)).toEqual([
        "mine",
      ]);
    },
  );

  it("finds the calendar home at sign-in and seals it with the account", async () => {
    const { sealed, calendarId } = await connected();
    expect(JSON.parse(sealed.get(calendarId)!)).toEqual({
      serverUrl: `${origin}/`,
      username: "me@example.test",
      password: "app-password",
      homeUrls: [home],
      attendeeEmails: ["me@example.test"],
    });
  });

  it("recognizes declined invitations for a non-email login at sync and recheck", async () => {
    const { provider, calendarId } = await connected("member");
    const events = await list(provider, calendarId);
    const declined = events.find((event) => event.declined);
    expect(declined).toBeDefined();
    expect(await provider.getEvent(declined!.id, signal)).toMatchObject({ declined: true });
  });

  it("rediscovers a missing saved home before listing events", async () => {
    const { provider, calendarId, fetch } = await connected();
    fetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await list(provider, calendarId)).length).toBeGreaterThan(0);
  });

  it("discovers a service path without credentials and checks every calendar home", async () => {
    const { provider, fetch } = setup();
    fetch
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: "/dav/" } }))
      .mockResolvedValueOnce(
        new Response(
          multistatus(
            response(
              "/dav/",
              "<d:current-user-principal><d:href>user/</d:href></d:current-user-principal>",
            ),
          ),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          multistatus(
            response(
              "/dav/user/",
              "<c:calendar-home-set><d:href>/empty/</d:href><d:href>/123/calendars/</d:href></c:calendar-home-set>",
            ),
          ),
        ),
      )
      .mockResolvedValueOnce(new Response(multistatus()));
    const sealed = await provider.verifyAccount(
      { serverUrl: origin, username: "me@example.test", password: "app-password" },
      signal,
    );
    expect(JSON.parse(sealed).homeUrls).toEqual([origin + "/empty/", home]);
    expect(fetch.mock.calls[1]?.[0].pathname).toBe("/.well-known/caldav");
    expect(fetch.mock.calls[1]?.[1].headers).toBeUndefined();
    expect(fetch.mock.calls[3]?.[0].pathname).toBe("/dav/user/");
  });

  it.each(["unavailable", "<d:response/>"])("rejects malformed discovery data %s", async (body) => {
    const { provider, calendarId, fetch } = await connected();
    fetch.mockResolvedValueOnce(new Response(multistatus(body), { status: 207 }));
    await expect(list(provider, calendarId)).rejects.toThrow(/multistatus|href/);
  });

  it("rejects a partial roster instead of treating a failed collection as removed", async () => {
    const { provider, calendarId, fetch } = await connected();
    fetch.mockResolvedValueOnce(
      new Response(
        multistatus(
          response(work, "<d:resourcetype><c:calendar/></d:resourcetype>"),
          response(personal, "<d:resourcetype/>").replace("200 OK", "503 Service Unavailable"),
        ),
        { status: 207 },
      ),
    );
    await expect(list(provider, calendarId)).rejects.toThrow("Incomplete calendar discovery");
  });

  it.each(["failed report", "scan limit"])(
    "keeps healthy calendars after a %s",
    async (failure) => {
      const { provider, calendarId, fetch } = await connected();
      const serve = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (url, init) => {
        if (url.href !== personal) return serve(url, init);
        if (failure === "failed report") return new Response(null, { status: 403 });
        const series = ics(
          "BEGIN:VEVENT",
          "UID:long",
          "DTSTART:19000101T120000Z",
          "DTEND:19000101T123000Z",
          "RRULE:FREQ=DAILY",
          "END:VEVENT",
        );
        return new Response(
          multistatus(
            response(
              "/123/calendars/personal/long.ics",
              `<c:calendar-data>${escapeXml(series)}</c:calendar-data>`,
            ),
          ),
          { status: 207 },
        );
      });
      const missing: ((id: string) => boolean)[] = [];
      const events = [];
      for await (const event of provider.listEvents(
        calendarId,
        {
          onIncomplete: (affected) => missing.push(affected),
        },
        signal,
      ))
        events.push(event);
      expect(events.some((event) => event.title === "Review")).toBe(true);
      expect(missing).toHaveLength(1);
      expect(missing[0]!(events[0]!.id)).toBe(false);
      const encoded = Buffer.from(JSON.stringify([personal + "away.ics", null])).toString(
        "base64url",
      );
      expect(missing[0]!(`${calendarId}.o.${encoded}`)).toBe(true);
    },
  );

  it("keeps credentials on the configured origin during discovery", async () => {
    const { provider, fetch, requests } = setup();
    fetch.mockImplementationOnce(
      async () =>
        new Response(
          multistatus(
            response(
              "/",
              "<d:current-user-principal><d:href>https://other.example.test/principal/</d:href></d:current-user-principal>",
            ),
          ),
          { status: 207 },
        ),
    );
    await expect(
      provider.verifyAccount(
        { serverUrl: origin, username: "me@example.test", password: "app-password" },
        signal,
      ),
    ).rejects.toThrow(MeetingCalendarConnectRejected);
    expect(requests).toEqual([]);
  });

  it("rejects refused credentials and non-HTTPS servers before storing anything", async () => {
    const { provider } = setup("other-password");
    await expect(
      provider.verifyAccount(
        { serverUrl: origin, username: "me@example.test", password: "app-password" },
        signal,
      ),
    ).rejects.toThrow(MeetingCalendarConnectRejected);
    await expect(
      provider.verifyAccount(
        { serverUrl: "http://caldav.example.test", username: "me", password: "x" },
        signal,
      ),
    ).rejects.toThrow(MeetingCalendarConnectRejected);
  });

  it("confirms an excluded occurrence without treating a failed read as deletion", async () => {
    const { provider, calendarId, fetch } = await connected();
    const event = (await list(provider, calendarId)).find((entry) => entry.seriesId)!;
    const send = fetch.getMockImplementation()!;
    let data = objects
      .get(standupUrl)!
      .replace("END:VEVENT", "EXDATE:20261123T090000Z\r\nEND:VEVENT");
    fetch.mockImplementation(async (url, init) =>
      init.method === "GET" ? new Response(data) : send(url, init),
    );
    await expect(provider.getEvent(event.id, signal)).resolves.toBeNull();
    data = "broken";
    await expect(provider.getEvent(event.id, signal)).rejects.toThrow();
  });

  it("lists meetings from event calendars only, with recurring series", async () => {
    const { provider, calendarId, requests } = await connected();
    requests.length = 0;
    await provider.getConnection(calendarId, signal);
    const events = await list(provider, calendarId);
    expect(requests.filter(({ method }) => method === "PROPFIND")).toHaveLength(1);
    expect(
      events.map(({ title, startsAt, seriesId, meetingUrl }) => ({
        title,
        startsAt: startsAt.toISOString(),
        recurring: seriesId !== null,
        meetingUrl,
      })),
    ).toEqual([
      {
        title: "Review",
        startsAt: "2026-11-19T15:00:00.000Z",
        recurring: false,
        meetingUrl: "https://example.zoom.us/j/123456789",
      },
      {
        title: "Standup & planning",
        startsAt: "2026-11-23T09:00:00.000Z",
        recurring: true,
        meetingUrl: "https://meet.google.com/abc-defg-hij",
      },
    ]);
    expect(events[1]?.seriesId).toMatch(/^[\w-]{43}$/u);
    expect(requests.some(({ url }) => url === reminders)).toBe(false);
    for (const event of events) {
      expect(event.id.length).toBeLessThanOrEqual(256);
      expect(provider.eventCalendarId(event.id)).toBe(calendarId);
      expect(await provider.getEvent(event.id, signal)).toEqual(event);
    }
  });

  it("does not fetch an event address outside the account's calendars", async () => {
    const { provider, calendarId, requests } = await connected();
    const forged = `${calendarId}.o.${Buffer.from(
      JSON.stringify(["https://attacker.example.test/steal.ics", null]),
    ).toString("base64url")}`;
    expect(await provider.getEvent(forged, signal)).toBeNull();
    expect(requests.some(({ url }) => url.includes("attacker"))).toBe(false);
    expect(provider.eventCalendarId("not-an-event")).toBeNull();
  });

  it("reports a revoked app password as a disconnected calendar", async () => {
    const { provider, calendarId, sealed } = await connected();
    expect(await provider.getConnection(calendarId, signal)).toEqual({
      calendarId,
      status: "connected",
    });
    const account = JSON.parse(sealed.get(calendarId)!);
    sealed.set(calendarId, JSON.stringify({ ...account, password: "revoked" }));
    expect(await provider.getConnection(calendarId, signal)).toEqual({
      calendarId,
      status: "disconnected",
    });
    expect(await provider.getConnection(randomUUID(), signal)).toBeNull();
  });

  it("accepts no change notifications and has no OAuth sign-in", () => {
    const { provider } = setup();
    expect(provider.verifyChange()).toBeNull();
    expect(() => provider.authorizationUrl()).toThrow();
  });
});
