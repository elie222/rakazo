import { createHash } from "node:crypto";
import type {
  CreateMeetingReservation,
  MeetingJoinRequest,
  MeetingProvider,
} from "@rakazo/adapter-kit";
import { MeetingCalendarScheduleRejected, RetryJobLaterError } from "@rakazo/adapter-kit";
import { cancelResponseBody, parseRetryAfter, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";
import { buildRecallBotConfig } from "./recall-meeting.js";

const createdBot = z.object({ id: z.string().uuid() });

/**
 * Bots reserved ahead of a meeting found outside the provider's own calendar integration.
 * One bot serves one Rakazo meeting session, found again through the session in its metadata.
 */
export class RecallScheduledBots {
  constructor(
    private readonly options: {
      meeting: Pick<MeetingProvider, "leave" | "find">;
      origin: string;
      apiKey: string;
      fetch?: typeof fetch;
    },
  ) {}

  async schedule(
    request: MeetingJoinRequest,
    joinAt: Date,
    signal: AbortSignal,
    createOnce?: CreateMeetingReservation,
  ) {
    const config = { ...buildRecallBotConfig(request), join_at: joinAt.toISOString() };
    const scheduleDigest = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    const body = { ...config, metadata: { ...config.metadata, scheduleDigest } };
    const found = await this.options.meeting.find(request.sessionId, signal);
    if (found?.status === "failed" || found?.status === "ended" || found?.status === "processing") {
      throw new MeetingCalendarScheduleRejected(
        "The scheduled participant is no longer available.",
      );
    }
    if (found?.scheduleDigest === scheduleDigest) return found.externalId;
    const existing = found?.externalId;
    if (existing) {
      const response = await this.call(`bot/${existing}/`, signal, "PATCH", body);
      cancelResponseBody(response);
      if (response.ok) return existing;
      if (response.status === 400 || response.status === 422) {
        throw new MeetingCalendarScheduleRejected(
          "The provider rejected the meeting update.",
          true,
        );
      }
      if (response.status !== 404) this.raise(response);
    }
    const create = () => this.create(body, signal);
    return createOnce ? createOnce(create, existing) : create();
  }

  private async create(body: unknown, signal: AbortSignal) {
    const response = await this.call("bot/", signal, "POST", body);
    if (!response.ok) {
      cancelResponseBody(response);
      if ([401, 403].includes(response.status)) throw new RetryJobLaterError(60_000);
      if ([400, 422].includes(response.status)) {
        throw new MeetingCalendarScheduleRejected("The provider rejected the scheduled meeting.");
      }
      this.raise(response);
    }
    return createdBot.parse(await readBoundedJsonResponse<unknown>(response, 64 * 1024, signal)).id;
  }

  async cancel(
    sessionId: string,
    externalId: string | null,
    signal: AbortSignal,
    pendingUntil?: Date,
  ) {
    const id = externalId ?? (await this.options.meeting.find(sessionId, signal))?.externalId;
    if (!id) {
      if (pendingUntil && pendingUntil.getTime() > Date.now()) throw new RetryJobLaterError(30_000);
      return;
    }
    await this.options.meeting.leave(id, signal, { scheduled: true });
  }

  private raise(response: Response): never {
    if (response.status === 429 || response.status === 507) {
      throw new RetryJobLaterError(parseRetryAfter(response.headers.get("retry-after")) ?? 30_000);
    }
    throw new Error(`Meeting provider returned HTTP ${response.status}.`);
  }

  private call(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    return (this.options.fetch ?? fetch)(new URL(`/api/v1/${path}`, this.options.origin), {
      method,
      headers: {
        Authorization: `Token ${this.options.apiKey}`,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      signal,
      redirect: "error",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
}
