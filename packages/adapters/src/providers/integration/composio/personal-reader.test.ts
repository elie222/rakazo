import { createAdapterContext } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { personalReader } from "./personal-reader.js";

const context = createAdapterContext({ spaceId: "space", userId: "owner" }, "bot", "read");
const connection = {
  externalId: "gmail",
  connectorId: "composio",
  id: "connection",
  providerRef: "first",
  displayName: "Work",
};
const request = {
  id: "1",
  threadId: "thread",
  internalDate: "100",
  labelIds: ["INBOX"],
  payload: {
    mimeType: "text/plain",
    headers: [{ name: "From", value: "other@example.test" }],
    body: { data: Buffer.from("Can you confirm the quantity?").toString("base64url") },
  },
};

it("reads all history pages on the pinned account and withdraws a request after a sent reply", async () => {
  const messages = [
    { ...request, id: "archived", internalDate: "50", labelIds: undefined },
    request,
  ];
  const bodies: string[] = [];
  const formats: string[] = [];
  const proxyExecute = vi.fn(async ({ connectedAccountId, endpoint, method, parameters }) => {
    expect(connectedAccountId).toBe("first");
    expect(method).toBe("GET");
    if (endpoint.endsWith("/profile"))
      return { status: 200, data: { historyId: "100", emailAddress: "me@example.test" } };
    if (endpoint.endsWith("/messages"))
      return { status: 200, data: { messages: [{ threadId: "thread" }] } };
    if (endpoint.endsWith("/history"))
      return {
        status: 200,
        data: parameters.some((p: { name: string }) => p.name === "pageToken")
          ? {
              historyId: "102",
              history: [{ messagesAdded: [{ message: { threadId: "thread" } }] }],
            }
          : { historyId: "101", nextPageToken: "next" },
      };
    if (endpoint.endsWith("/messages/1")) {
      bodies.push(request.id);
      return { status: 200, data: request };
    }
    formats.push(parameters.find((p: { name: string }) => p.name === "format").value);
    return { status: 200, data: { id: "thread", messages } };
  });
  const active = ["first"];
  const provider = personalReader(async (_, id) =>
    active.includes(id) ? { proxyExecute } : undefined,
  );
  const allowed = vi.fn(async () => {});
  const box = await provider.open(connection, context, allowed);
  if (!("changes" in box)) throw new Error("Missing mailbox");
  active.unshift("second");
  expect(await box.changes(box.cursor)).toEqual({ cursor: "102", threads: ["thread"] });
  expect(await box.latest("thread")).toMatchObject({ text: "Can you confirm the quantity?" });
  messages.push({ ...request, id: "2", internalDate: "200", labelIds: ["SENT"] });
  expect(await box.latest("thread")).toBeNull();
  expect(formats).toEqual(["metadata", "metadata"]);
  await box.verifyAccess();
  expect(bodies).toEqual(["1"]);
  active.pop();
  await expect(provider.open(connection, context, allowed)).rejects.toThrow();
  expect(provider.kind({ ...connection, organizationId: "organization" })).toBeUndefined();
  expect(provider.kind({ ...connection, externalId: "outlook" })).toBeUndefined();
});

it("reads the inline plain part and compares the sender's mailbox exactly", async () => {
  const from = { name: "From", value: "Mariana <mariana@example.test>" };
  const headers = [from, { name: "Subject", value: "Order\r\n2026" }];
  const payload = {
    mimeType: "multipart/related",
    body: {},
    parts: [
      {
        ...request.payload,
        headers: [{ name: "Content-Disposition", value: "attachment" }],
        body: { data: Buffer.from("Not the request").toString("base64url") },
      },
      {
        mimeType: "multipart/alternative",
        body: {},
        parts: [{ mimeType: "text/html", body: {} }, request.payload],
      },
    ],
  };
  const proxyExecute = vi.fn(async ({ endpoint }) => {
    if (endpoint.endsWith("/profile"))
      return { status: 200, data: { historyId: "1", emailAddress: "ana@example.test" } };
    if (endpoint.endsWith("/messages/1")) return { status: 200, data: { ...request, payload } };
    return {
      status: 200,
      data: { id: "thread", messages: [{ ...request, payload: { headers } }] },
    };
  });
  const reader = personalReader(async () => ({ proxyExecute }));
  const box = await reader.open(connection, context, async () => {});
  if (!("changes" in box)) throw new Error("Missing mailbox");
  expect(await box.latest("thread")).toMatchObject({
    sender: "mariana@example.test",
    subject: "Order 2026",
    text: "Can you confirm the quantity?",
  });
  from.value = "Me <ANA@example.test>";
  expect(await box.latest("thread")).toBeNull();
});

it("resumes a long history at the next page and refuses a repeated token", async () => {
  let repeat = false;
  const proxyExecute = vi.fn(async ({ endpoint, parameters }) => {
    if (endpoint.endsWith("/profile"))
      return { status: 200, data: { historyId: "1", emailAddress: "me@example.test" } };
    const token = parameters.find((p: { name: string }) => p.name === "pageToken")?.value;
    const index = Number(token ?? 0);
    return {
      status: 200,
      data: {
        historyId: "50",
        history: [{ messagesAdded: [{ message: { threadId: String(index) } }] }],
        nextPageToken: repeat ? "1" : index < 10 ? String(index + 1) : undefined,
      },
    };
  });
  const reader = personalReader(async () => ({ proxyExecute }));
  const box = await reader.open(connection, context, async () => {});
  if (!("changes" in box)) throw new Error("Missing mailbox");
  const partial = await box.changes(box.cursor);
  expect(partial.more).toBe(true);
  expect(partial.threads).toHaveLength(10);
  expect(await box.changes(partial.cursor)).toEqual({ cursor: "50", threads: ["10"] });
  repeat = true;
  await expect(box.changes(box.cursor)).rejects.toThrow("Repeated mailbox page");
});

it("recovers a lost history window and replays arrivals since the start of the scan", async () => {
  let historyId = "10";
  const proxyExecute = vi.fn(async ({ endpoint, parameters }) => {
    if (endpoint.endsWith("/profile"))
      return { status: 200, data: { historyId, emailAddress: "me@example.test" } };
    const value = (key: string) => parameters.find((p: { name: string }) => p.name === key)?.value;
    if (endpoint.endsWith("/history")) {
      if (value("startHistoryId") === "1") return { status: 404, data: {} };
      expect(value("startHistoryId")).toBe("10");
      return {
        status: 200,
        data: { historyId, history: [{ messagesAdded: [{ message: { threadId: "arrival" } }] }] },
      };
    }
    expect(value("q")).toMatch(/^in:inbox after:\d+$/u);
    if (value("pageToken")) return { status: 200, data: { messages: [{ threadId: "recent" }] } };
    const messages = Array.from({ length: 100 }, (_, i) => ({ threadId: String(i) }));
    return { status: 200, data: { messages, nextPageToken: "resume" } };
  });
  const reader = personalReader(async () => ({ proxyExecute }));
  const open = async () => {
    const box = await reader.open(connection, context, async () => {});
    if (!("changes" in box)) throw new Error("Missing mailbox");
    return box;
  };
  const first = await (await open()).changes("1");
  expect(first.threads).toHaveLength(100);
  historyId = "12";
  const box = await open();
  const recovered = await box.changes(first.cursor);
  expect(recovered).toEqual({ cursor: "10", threads: ["recent"], more: true });
  expect(await box.changes(recovered.cursor)).toEqual({ cursor: "12", threads: ["arrival"] });
});

it("limits calendar reads to an owned collection and includes accepted busy events across pages", async () => {
  const identity = "owner@example.test";
  let empty = true;
  const event = {
    id: "meeting",
    etag: "v1",
    summary: "Planning",
    status: "confirmed",
    attendees: [{ self: true, responseStatus: "accepted" }],
    start: { dateTime: "2026-03-10T09:00:00Z" },
    end: { dateTime: "2026-03-10T10:00:00Z" },
  };
  const proxyExecute = vi.fn(async ({ endpoint, parameters }) => {
    if (endpoint.endsWith("/calendarList"))
      return {
        status: 200,
        data: {
          items: [
            { id: identity, summary: "Personal", primary: true, accessRole: "owner" },
            { id: "other", summary: "Personal", accessRole: "reader" },
          ],
        },
      };
    expect(endpoint).toBe(
      "https://www.googleapis.com/calendar/v3/calendars/owner%40example.test/events",
    );
    if (empty) return { status: 200, data: {} };
    const next = parameters.some((p: { name: string }) => p.name === "pageToken");
    return {
      status: 200,
      data: next
        ? { items: [event] }
        : {
            nextPageToken: "more",
            items: [
              { ...event, id: "untitled", summary: undefined },
              { ...event, visibility: "private" },
              { ...event, transparency: "transparent" },
              { ...event, attendeesOmitted: true },
              { ...event, attendees: [{ self: true, responseStatus: "declined" }] },
            ],
          },
    };
  });
  const reader = personalReader(async () => ({ proxyExecute }));
  const calendar = await reader.open(
    { ...connection, externalId: "googlecalendar" },
    context,
    async () => {},
  );
  if (!("busy" in calendar)) throw new Error("Missing calendar");
  const now = Date.parse("2026-03-10T08:00:00Z");
  await expect(calendar.busy("other", now)).rejects.toThrow();
  await expect(calendar.busy(identity, now)).resolves.toEqual([]);
  empty = false;
  expect(await calendar.busy(identity, now)).toEqual([
    expect.objectContaining({ id: "untitled", title: "" }),
    {
      id: event.id,
      version: event.etag,
      title: event.summary,
      start: Date.parse(event.start.dateTime),
      end: Date.parse(event.end.dateTime),
    },
  ]);
});
