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
  const messages = [request];
  const bodies: string[] = [];
  const proxyExecute = vi.fn(async ({ connectedAccountId, endpoint, method, parameters }) => {
    expect(connectedAccountId).toBe("first");
    expect(method).toBe("GET");
    if (endpoint.endsWith("/profile"))
      return { status: 200, data: { historyId: "100", emailAddress: "me@example.test" } };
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
    expect(parameters).toContainEqual(
      expect.objectContaining({ name: "format", value: "metadata" }),
    );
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
  expect(bodies).toEqual(["1"]);
  active.pop();
  await expect(provider.open(connection, context, allowed)).rejects.toThrow();
  expect(provider.kind({ ...connection, organizationId: "organization" })).toBeUndefined();
  expect(provider.kind({ ...connection, externalId: "outlook" })).toBeUndefined();
});

it("does not commit a truncated history or assume a missing cursor is a deletion", async () => {
  let expired = false;
  const proxyExecute = vi.fn(async ({ endpoint }) =>
    endpoint.endsWith("/profile")
      ? { status: 200, data: { historyId: "1", emailAddress: "me@example.test" } }
      : expired
        ? { status: 404, data: {} }
        : { status: 200, data: { historyId: "5", nextPageToken: "loop" } },
  );
  const reader = personalReader(async () => ({ proxyExecute }));
  const box = await reader.open(connection, context, async () => {});
  if (!("changes" in box)) throw new Error("Missing mailbox");
  await expect(box.changes(box.cursor)).rejects.toThrow();
  expired = true;
  expect(await box.changes(box.cursor)).toBeNull();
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
    {
      id: event.id,
      version: event.etag,
      title: event.summary,
      start: Date.parse(event.start.dateTime),
      end: Date.parse(event.end.dateTime),
    },
  ]);
});
