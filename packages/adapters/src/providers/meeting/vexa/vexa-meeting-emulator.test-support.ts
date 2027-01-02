import { createHmac } from "node:crypto";
import type { WithVexaRoom } from "./vexa-meeting.js";
import { VexaMeetingProvider } from "./vexa-meeting.js";

const webhookSecret = "fake-vexa-webhook-secret";
const NOW = "2026-11-19T18:00:00.123456Z";

export function vexaProvider(
  emulator = new VexaMeetingEmulator(),
  withRoom: WithVexaRoom = (_room, signal, work) => work(signal),
) {
  return new VexaMeetingProvider({
    baseUrl: "https://vexa.example.test/gateway/",
    apiKey: "fake-key",
    webhookSecret,
    withRoom,
    fetch: emulator.fetch,
  });
}

export function signedVexaEvent(event_type: string, meeting: unknown, sentAt = Date.now()) {
  const raw = JSON.stringify({ event_id: "evt_1", event_type, created_at: NOW, data: { meeting } });
  const timestamp = Math.floor(sentAt / 1000).toString();
  const digest = createHmac("sha256", webhookSecret).update(`${timestamp}.${raw}`).digest("hex");
  return {
    raw,
    headers: new Headers({
      "X-Webhook-Timestamp": timestamp,
      "X-Webhook-Signature": `sha256=${digest}`,
    }),
  };
}

interface Row {
  id: number;
  platform: string;
  native_meeting_id: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  data: Record<string, unknown> & { metadata?: Record<string, unknown> };
}

/** The Vexa 1.0.2 gateway routes the adapter uses: one open meeting per room, stops by room. */
export class VexaMeetingEmulator {
  requests: Array<{ method: string; path: string; body: unknown }> = [];
  rows: Row[] = [];
  /** Answers the next bot request with this status, before or after the bot is created. */
  botFailure: { status: number; created: boolean } | undefined;

  finish(status: "completed" | "failed" = "completed", data: object = {}) {
    const row = this.rows.at(-1)!;
    row.status = status;
    Object.assign(row.data, data);
    return row;
  }

  /** Runs when a stop reaches Vexa, before it looks for the room's bot. */
  beforeStop: (() => Promise<unknown>) | undefined;

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/gateway/", "");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path, body });
    if (new Headers(init?.headers).get("x-api-key") !== "fake-key") return reply(401);

    if (method === "POST" && path === "meetings") {
      const row: Row = {
        id: this.requests.length,
        platform: "unknown",
        native_meeting_id: null,
        status: "idle",
        created_at: NOW,
        updated_at: NOW,
        data: { auto_join: body.auto_join },
      };
      this.rows.push(row);
      return reply(201, row);
    }
    if (method === "GET" && path === "meetings") {
      const wanted = JSON.parse(url.searchParams.get("metadata") ?? "{}");
      const contains = ({ data }: Row) =>
        Object.entries(wanted).every(([key, value]) => data.metadata?.[key] === value);
      return reply(200, { meetings: this.rows.filter(contains) });
    }
    if (method === "POST" && path === "bots") return this.startBot(body.meeting_url);
    const [resource, ...rest] = path.split("/");
    if (resource === "bots") {
      await this.beforeStop?.();
      const [platform, room] = [rest[0]!, decodeURIComponent(rest[1]!)];
      const row = this.open(platform, room);
      if (!row) {
        const known = this.rows.some(
          (other) => other.platform === platform && other.native_meeting_id === room,
        );
        return known ? reply(200, { status: "already_stopped" }) : reply(404);
      }
      row.status = "stopping";
      return reply(200, { status: "stopping" });
    }
    const row = this.rows.find(({ id }) => String(id) === rest[resource === "transcripts" ? 1 : 0]);
    if (!row) return reply(404);
    if (resource === "transcripts") return reply(200, transcriptOf(row));
    if (rest[1] === "annotate") {
      row.data.metadata = { ...row.data.metadata, ...body.metadata };
    } else if (method === "PATCH") {
      const room = roomOf(body.meeting_url);
      if (this.open(room.platform, room.native_meeting_id)) return reply(409);
      Object.assign(row, room);
    } else if (method === "DELETE") {
      if (!["idle", "completed", "failed"].includes(row.status)) return reply(409);
      this.rows = this.rows.filter((other) => other !== row);
      return reply(204);
    }
    return reply(200, row);
  };

  private startBot(meetingUrl: string) {
    const failure = this.botFailure;
    this.botFailure = undefined;
    if (failure && !failure.created) return reply(failure.status);
    const room = roomOf(meetingUrl);
    const plan = this.open(room.platform, room.native_meeting_id);
    if (plan?.status !== "idle") return reply(409);
    plan.status = "requested";
    return failure ? reply(failure.status) : reply(201, plan);
  }

  private open(platform: string, room: string) {
    return this.rows.find(
      (row) =>
        row.platform === platform &&
        row.native_meeting_id === room &&
        row.status !== "completed" &&
        row.status !== "failed",
    );
  }
}

function roomOf(meetingUrl: string) {
  const { hostname, pathname } = new URL(meetingUrl);
  return {
    platform: hostname === "meet.google.com" ? "google_meet" : "teams",
    native_meeting_id: pathname.split("/").at(-1)!,
  };
}

function transcriptOf(row: Row) {
  const line = (speaker: string, text: string, seconds: string, extra: object = {}) => ({
    start: 1_795_111_200,
    end: 1_795_111_201,
    speaker,
    text,
    completed: true,
    absolute_start_time: `2026-11-19T18:00:${seconds}Z`,
    ...extra,
  });
  return {
    ...row,
    start_time: "2026-11-19T18:00:00Z",
    segments: [
      line("Atlas", "Rakazo is capturing audio.", "00.500", { source: "chat" }),
      line("Alex Rivera", "Friday.", "02.600"),
      line("Sam Chen", "Yes.", "01.100"),
      line("", "Agreed.", "03.000"),
      line("Alex Rivera", "Fri", "03.500", { completed: false }),
    ],
  };
}

function reply(status: number, body?: unknown) {
  return body === undefined ? new Response(null, { status }) : Response.json(body, { status });
}
