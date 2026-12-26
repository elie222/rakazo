import type { Composio } from "@composio/core";
import type {
  AdapterContext,
  ConnectedConnector,
  PersonalAgenda,
  PersonalInbox,
  PersonalReader,
} from "@rakazo/adapter-kit";
import { parseRetryAfter } from "@rakazo/core";
import { z } from "zod";

type Read = (url: string, params?: Record<string, string | number>) => Promise<unknown>;
const gmail = "https://gmail.googleapis.com/gmail/v1/users/me";
const calendars = "https://www.googleapis.com/calendar/v3";
const id = z.string().min(1);
const header = z.object({ name: id, value: z.string() });
const message = z.object({
  id,
  threadId: id,
  internalDate: z.string().regex(/^\d+$/u),
  labelIds: z.array(id),
  payload: z.object({ headers: z.array(header) }),
});
const messages = z.object({
  messages: z.array(z.object({ threadId: id })).optional(),
  nextPageToken: id.optional(),
});
const page = z.object({
  historyId: id,
  nextPageToken: id.optional(),
  history: z
    .array(
      z.object({
        messagesAdded: z.array(z.object({ message: z.object({ threadId: id }) })).optional(),
      }),
    )
    .optional(),
});
const continuation = z.object({ start: id, token: id.optional(), after: z.int().optional() });

async function changes(read: Read, cursor: string, historyId: string) {
  let { start, token, after } = cursor.startsWith("{")
    ? continuation.parse(JSON.parse(cursor))
    : { start: cursor, token: undefined, after: undefined };
  const threads = new Set<string>();
  const visited = new Set<string>();
  for (let n = 0; n < 10; n++) {
    if (token) visited.add(token);
    const params = { maxResults: 100, ...(token ? { pageToken: token } : {}) };
    if (after === undefined) {
      const data = await read(`${gmail}/history`, {
        ...params,
        startHistoryId: start,
        historyTypes: "messageAdded",
        fields: "historyId,nextPageToken,history(messagesAdded(message(threadId)))",
      });
      if (data !== null) {
        const result = page.parse(data);
        for (const entry of result.history ?? [])
          for (const { message } of entry.messagesAdded ?? []) threads.add(message.threadId);
        if (!result.nextPageToken) return { threads: [...threads], cursor: result.historyId };
        token = result.nextPageToken;
      } else {
        // Pin the pre-scan history ID so arrivals during recovery are replayed afterward.
        if (start === historyId && !token) throw new Error("Mailbox history unavailable");
        start = historyId;
        after = Math.floor(Date.now() / 1000) - 48 * 3600;
        token = undefined;
        visited.clear();
        continue;
      }
    } else {
      const data = await read(`${gmail}/messages`, {
        ...params,
        q: `in:inbox after:${after}`,
        fields: "nextPageToken,messages(threadId)",
      });
      if (data === null && token) {
        token = undefined;
        continue;
      }
      const result = messages.parse(data);
      for (const message of result.messages ?? []) threads.add(message.threadId);
      if (!result.nextPageToken) return { threads: [...threads], cursor: start, more: true };
      token = result.nextPageToken;
    }
    if (visited.has(token)) throw new Error("Repeated mailbox page");
    if (threads.size >= 100) break;
  }
  return { threads: [...threads], cursor: JSON.stringify({ start, token, after }), more: true };
}

const mimePart = z.object({
  mimeType: id.toLowerCase(),
  filename: z.string().optional(),
  headers: z.array(header).optional(),
  body: z.object({ data: z.string().optional(), attachmentId: id.optional() }),
  parts: z.array(z.unknown()).optional(),
});

function plain(part: unknown, depth = 0): string {
  if (depth > 4) return "";
  const data = mimePart.safeParse(part);
  if (!data.success || data.data.filename || data.data.body.attachmentId) return "";
  const { mimeType, body, parts, headers } = data.data;
  if (
    headers?.some(
      (h) => h.name.toLowerCase() === "content-disposition" && /^\s*attachment\b/iu.test(h.value),
    )
  )
    return "";
  if (mimeType === "text/plain" && body.data)
    return Buffer.from(body.data.slice(0, 6000), "base64url").toString("utf8").trim();
  if (
    ["multipart/alternative", "multipart/mixed", "multipart/related", "multipart/signed"].includes(
      mimeType,
    )
  ) {
    for (const child of parts ?? []) {
      const text = plain(child, depth + 1);
      if (text) return text;
    }
  }
  return "";
}
async function inbox(read: Read): Promise<PersonalInbox> {
  const { emailAddress, historyId } = z
    .object({ emailAddress: z.email(), historyId: id })
    .parse(await read(`${gmail}/profile`, { fields: "emailAddress,historyId" }));
  return {
    identity: emailAddress.toLowerCase(),
    cursor: historyId,
    deliveryProvider: "gmail",
    deliveryKey: (accountId, messageId) => `gmail:${accountId}:${messageId}`,
    async verifyAccess() {
      // A metadata-only token cannot perform a full thread read or use a search query.
      for (const folder of ["in:inbox", "in:sent"]) {
        const result = messages.parse(
          await read(`${gmail}/messages`, {
            maxResults: 1,
            q: folder,
            fields: "messages(threadId)",
          }),
        );
        const first = result.messages?.[0]?.threadId;
        if (!first) continue;
        if (!/^[a-zA-Z0-9_-]+$/u.test(first)) throw new Error("Invalid thread");
        const thread = z
          .object({ id, messages: z.array(z.object({ labelIds: z.array(id) })).min(1) })
          .parse(
            await read(`${gmail}/threads/${first}`, {
              format: "full",
              fields: "id,messages(labelIds)",
            }),
          );
        if (
          thread.id !== first ||
          !thread.messages.some((m) => m.labelIds.includes(folder === "in:sent" ? "SENT" : "INBOX"))
        )
          throw new Error("Mailbox access incomplete");
      }
    },
    changes: (cursor) => changes(read, cursor, historyId),
    async latest(thread) {
      if (!/^[a-zA-Z0-9_-]+$/u.test(thread)) throw new Error("Invalid thread");
      const raw = await read(`${gmail}/threads/${thread}`, {
        format: "metadata",
        fields: "id,messages(id,threadId,internalDate,labelIds,payload(headers))",
      });
      if (raw === null) return null;
      const response = z.object({ id, messages: z.array(message).min(1) }).parse(raw);
      if (response.id !== thread || response.messages.some((m) => m.threadId !== thread))
        throw new Error("Invalid conversation");
      const sorted = response.messages.sort(
        (a, b) => Number(b.internalDate) - Number(a.internalDate),
      );
      const latest = sorted[0]!;
      if (
        sorted[1]?.internalDate === latest.internalDate ||
        !latest.labelIds.includes("INBOX") ||
        latest.labelIds.some((label) =>
          ["SENT", "DRAFT", "SPAM", "TRASH", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL"].includes(
            label,
          ),
        )
      )
        return null;
      const headers = new Map(latest.payload.headers.map((h) => [h.name.toLowerCase(), h.value]));
      const { addressParser, decodeWords } = await import("postal-mime");
      const from = latest.payload.headers.filter((h) => h.name.toLowerCase() === "from");
      const addresses = from.length === 1 ? addressParser(from[0]!.value) : [];
      const sender =
        addresses.length === 1 ? addresses[0]?.address?.trim().toLowerCase() : undefined;
      if (
        !sender ||
        !z.email().safeParse(sender).success ||
        sender === emailAddress.toLowerCase() ||
        headers.has("list-id") ||
        headers.has("list-unsubscribe") ||
        headers.has("precedence") ||
        (headers.get("auto-submitted") ?? "no").toLowerCase() !== "no"
      )
        return null;
      // Fetch one body only after checking the entire conversation for a reply.
      if (!/^[a-zA-Z0-9_-]+$/u.test(latest.id)) throw new Error("Invalid message");
      const body = z.object({ id, threadId: id, payload: z.unknown() }).parse(
        await read(`${gmail}/messages/${latest.id}`, {
          format: "full",
          fields: "id,threadId,payload(mimeType,filename,headers,body,parts)",
        }),
      );
      if (body.id !== latest.id || body.threadId !== thread) throw new Error("Wrong message");
      const text = plain(body.payload);
      if (!text) return null;
      const subject = decodeWords(headers.get("subject") ?? "")
        .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
        .trim()
        .slice(0, 200);
      return {
        id: latest.id,
        thread,
        received: Number(latest.internalDate),
        text,
        sender,
        subject,
      };
    },
  };
}

const calendar = z.object({ id, summary: id, primary: z.boolean().optional(), accessRole: id });
const event = z.object({
  id,
  etag: id,
  summary: z.string().optional(),
  visibility: id.optional(),
  status: id,
  transparency: id.optional(),
  organizer: z.object({ self: z.boolean().optional() }).optional(),
  attendeesOmitted: z.boolean().optional(),
  attendees: z
    .array(z.object({ self: z.boolean().optional(), responseStatus: id.optional() }))
    .optional(),
  start: z.object({ dateTime: id.optional() }),
  end: z.object({ dateTime: id.optional() }),
});
async function agenda(read: Read): Promise<PersonalAgenda> {
  const list = z.object({ items: z.array(calendar), nextPageToken: id.optional() }).parse(
    await read(`${calendars}/users/me/calendarList`, {
      maxResults: 250,
      fields: "nextPageToken,items(id,summary,primary,accessRole)",
    }),
  );
  const identity = list.items.find((c) => c.primary && c.accessRole === "owner")?.id;
  if (!identity || list.nextPageToken) throw new Error("Cannot identify calendar account");
  const collections = list.items
    .filter((c) => c.accessRole === "owner")
    .map((c) => ({ id: c.id, name: c.summary }));
  return {
    identity,
    collections,
    async busy(calendarId, now) {
      if (
        !collections.some((c) => c.id === calendarId) ||
        calendarId === "." ||
        calendarId === ".."
      )
        throw new Error("Unrecognized calendar");
      const result: Awaited<ReturnType<PersonalAgenda["busy"]>> = [];
      let token: string | undefined;
      for (let i = 0; i < 10; i++) {
        const response = z
          .object({ items: z.array(event).default([]), nextPageToken: id.optional() })
          .parse(
            await read(`${calendars}/calendars/${encodeURIComponent(calendarId)}/events`, {
              singleEvents: "true",
              fields:
                "nextPageToken,items(id,etag,summary,visibility,status,transparency,organizer(self),attendeesOmitted,attendees(self,responseStatus),start,end)",
              timeMin: new Date(now).toISOString(),
              timeMax: new Date(now + 48 * 3600000).toISOString(),
              maxResults: 200,
              ...(token ? { pageToken: token } : {}),
            }),
          );
        for (const e of response.items) {
          const self = e.attendees?.find((a) => a.self);
          if (
            !e.start.dateTime ||
            !e.end.dateTime ||
            !e.summary ||
            e.status !== "confirmed" ||
            (e.transparency ?? "opaque") !== "opaque" ||
            !["public", "default"].includes(e.visibility ?? "default") ||
            e.attendeesOmitted ||
            !(self ? self.responseStatus === "accepted" : e.organizer?.self)
          )
            continue;
          const start = Date.parse(e.start.dateTime),
            end = Date.parse(e.end.dateTime);
          if (!Number.isFinite(start) || !Number.isFinite(end))
            throw new Error("Missing calendar time");
          result.push({ id: e.id, version: e.etag, title: e.summary.slice(0, 200), start, end });
        }
        if (!response.nextPageToken) return result;
        token = response.nextPageToken;
      }
      throw new Error("Incomplete calendar report");
    },
  };
}

export function personalReader(
  toolsFor: (
    connection: ConnectedConnector,
    account: string,
    context: AdapterContext,
  ) => Promise<Pick<Composio["tools"], "proxyExecute"> | undefined>,
): PersonalReader {
  return {
    kind(connection) {
      if (!connection.providerRef || connection.organizationId) return;
      switch (connection.externalId.toLowerCase()) {
        case "gmail":
          return "inbox";
        case "googlecalendar":
          return "agenda";
      }
    },
    async open(connection, context, authorize) {
      const connectedAccountId = connection.providerRef;
      const kind = this.kind(connection);
      if (!kind || !connectedAccountId) throw new Error("No personal reader");
      await authorize();
      const tools = await toolsFor(connection, connectedAccountId, context);
      if (!tools) throw new Error("Inactive connection");
      const read: Read = async (endpoint, values = {}) => {
        await authorize();
        context.signal.throwIfAborted();
        const result = await tools.proxyExecute(
          {
            connectedAccountId,
            method: "GET",
            endpoint,
            parameters: Object.entries(values).map(([name, value]) => ({
              name,
              value,
              in: "query",
            })),
          },
          { signal: context.signal },
        );
        if (
          endpoint.startsWith(`${gmail}/`) &&
          (result.status === 404 || (result.status === 400 && values.pageToken))
        )
          return null;
        if (result.status === 429 || result.status === 503) {
          const headers = z.object({ headers: z.record(z.string(), z.string()) }).safeParse(result);
          const wait = parseRetryAfter(
            headers.success
              ? (headers.data.headers["retry-after"] ?? headers.data.headers["Retry-After"])
              : null,
            Date.now(),
            365 * 86400000,
          );
          if (wait)
            throw Object.assign(new Error("Account unavailable"), {
              until: new Date(Date.now() + wait),
            });
        }
        if (result.status !== 200 || !result.data) throw new Error("Incomplete personal source");
        return result.data;
      };
      return kind === "inbox" ? inbox(read) : agenda(read);
    },
  };
}
