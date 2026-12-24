import type {
  IncomingBotCall,
  NotificationResumeReason,
  PageAskEvent,
  PageCollectionsTick,
  PageSourceTick,
} from "@rakazo/contracts";
import {
  IncomingBotCallSchema,
  PageAskEventSchema,
  PageCollectionsTickSchema,
  PageSourceTickSchema,
  SpaceChangeKind,
} from "@rakazo/contracts";
import {
  cancelResponseBody,
  displayIdentityEvent,
  IDLE_TIMEOUT_MS,
  isServerUnreachable,
  isUnreachableStatus,
  MAX_RPC_RESPONSE_BYTES,
  newClientId,
  readBoundedJsonResponse,
  requestDeadline,
} from "@rakazo/core";
import { identityLabels } from "@rakazo/i18n/identity-display";
import {
  beginMobileAvatarFeed,
  mobileLogoAvatarActivity,
  syncMobileAvatarSession,
} from "../bots/logo-avatar-activity";
import type { ApiRequestContext } from "./api";
import { captureApiRequestContext, currentApiBase, httpError, noteServerReachable } from "./api";
import { fetchServer } from "./server-headers";
import { currentSessionGeneration } from "./session";

type ThreadEvent = {
  id?: string;
  createdAt?: string;
  botId?: string;
  type: string;
  chatOnly?: boolean;
  cursor?: string;
  seq?: number;
  runId?: string;
  threadId?: string;
  payload?: Record<string, unknown>;
};
export async function subscribeThread(
  target: { botId: string; sideThreadId?: string } | { groupId: string },
  cursor: number,
  onEvent: (event: ThreadEvent) => void,
  signal: AbortSignal,
  requestContext?: ApiRequestContext,
) {
  const context = requestContext ?? (await captureApiRequestContext());
  syncMobileAvatarSession(currentApiBase(), currentSessionGeneration());
  const activityFeed = beginMobileAvatarFeed(target, cursor);
  return subscribeRpcEvents(
    "threads/subscribe",
    { ...target, cursor },
    (event) => {
      const threadId = event.threadId ?? activityFeed.threadId;
      if (threadId && typeof event.seq === "number" && event.seq > cursor)
        mobileLogoAvatarActivity.apply(activityFeed.source, {
          threadId,
          seq: event.seq,
          botId: event.botId,
          runId: event.runId,
          type: event.type,
          payload: event.payload ?? {},
        });
      onEvent(displayIdentityEvent(event, identityLabels()));
    },
    signal,
    context,
    () => mobileLogoAvatarActivity.resetSource(activityFeed.source),
  );
}
export async function subscribeIncomingCallEvents(
  onCalls: (calls: IncomingBotCall[]) => void,
  signal: AbortSignal,
) {
  const context = await captureApiRequestContext(null);
  return subscribeRpcEvents(
    "notifications/subscribeCalls",
    {},
    (event) => {
      if (event.type !== "incoming.calls") return;
      const calls = IncomingBotCallSchema.array().safeParse(event.payload?.calls);
      if (calls.success) onCalls(calls.data);
    },
    signal,
    context,
  );
}
/**
 * Calls `onSignal` for each roster signal, `onSpaceChange` for each Space change signal and
 * `onOrganizationsChange` when the user's organizations or their members may have changed: each
 * kind once when the stream opens, then once per change. Kinds this build does not know are skipped.
 */
export async function subscribeRosterSignals(
  onSignal: (chatOnly: boolean) => void,
  signal: AbortSignal,
  onSpaceChange: (kind: SpaceChangeKind) => void = () => {},
  onOrganizationsChange: () => void = () => {},
  resume?: {
    cursor: string;
    telemetry?: { attempt?: number; reason?: NotificationResumeReason };
  },
) {
  const context = await captureApiRequestContext();
  return subscribeRpcEvents(
    "notifications/subscribe",
    resume
      ? { cursor: resume.cursor, ...(resume.telemetry ? { resume: resume.telemetry } : {}) }
      : {},
    (event) => {
      if (resume && event.cursor && !signal.aborted) resume.cursor = event.cursor;
      if (event.type === "roster") onSignal(event.chatOnly === true);
      if (event.type === "organizations") onOrganizationsChange();
      const kind = SpaceChangeKind.safeParse(event.type);
      if (kind.success) onSpaceChange(kind.data);
    },
    signal,
    context,
    undefined,
    (frame) => frame,
  );
}
/** A page's question to its bot: the text of the bot's reply, or null when there is none. */
export async function askPage(
  pageId: string,
  text: string,
  signal: AbortSignal,
): Promise<string | null> {
  const context = await captureApiRequestContext();
  let answer: string | null = null;
  await subscribeRpcEvents<PageAskEvent>(
    "pages/ask",
    { pageId, text, clientNonce: newClientId() },
    (event) => {
      if (event.kind === "answer") answer = event.text;
    },
    signal,
    context,
    undefined,
    (json) => PageAskEventSchema.safeParse(json).data ?? null,
  );
  return answer;
}
/** A server stream as an async iterator. Ends when the stream does; a refusal throws. */
async function* rpcEvents<T extends { type: string }>(
  procedure: string,
  input: Record<string, unknown>,
  parse: (json: unknown) => T | null,
  signal: AbortSignal,
  viewerSpaceId: string | undefined,
): AsyncGenerator<T> {
  const context = await captureApiRequestContext(viewerSpaceId);
  const queue: T[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  let failure: unknown;
  void subscribeRpcEvents<T>(
    procedure,
    input,
    (event) => {
      queue.push(event);
      wake?.();
    },
    signal,
    context,
    undefined,
    parse,
  )
    .catch((error: unknown) => {
      failure = error;
    })
    .finally(() => {
      ended = true;
      wake?.();
    });
  for (;;) {
    const event = queue.shift();
    if (event) yield event;
    else if (ended) break;
    else
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
  }
  if (failure !== undefined) throw failure;
}

/**
 * The server's signals for one live source of a page, as this viewer: a content-free tick at the
 * interval the page declares, and heartbeats between.
 */
export function pageSourceTicks(
  page: { id: string; version: number; viewerSpaceId?: string },
  sourceId: string,
  signal: AbortSignal,
): AsyncGenerator<PageSourceTick> {
  return rpcEvents(
    "pages/followSource",
    { pageId: page.id, version: page.version, sourceId },
    (json) => PageSourceTickSchema.safeParse(json).data ?? null,
    signal,
    page.viewerSpaceId,
  );
}

/** The server's content-free signals that a list this page shows may have changed. */
export function pageListTicks(
  page: { id: string; viewerSpaceId?: string },
  signal: AbortSignal,
): AsyncGenerator<PageCollectionsTick> {
  return rpcEvents(
    "pages/followCollections",
    { pageId: page.id },
    (json) => PageCollectionsTickSchema.safeParse(json).data ?? null,
    signal,
    page.viewerSpaceId,
  );
}
// Heartbeats prove liveness only; forwarding one would advance the caller's cursor.
const threadEventFrame = (json: ThreadEvent) =>
  json.type && json.type !== "heartbeat" ? json : null;

async function subscribeRpcEvents<Event = ThreadEvent>(
  procedure: string,
  input: Record<string, unknown>,
  onEvent: (event: Event) => void,
  signal: AbortSignal,
  context: ApiRequestContext,
  onClose: () => void = () => {},
  read: (json: ThreadEvent) => Event | null = threadEventFrame as (
    json: ThreadEvent,
  ) => Event | null,
) {
  const current = () =>
    context.apiBase === currentApiBase() &&
    context.sessionGeneration === currentSessionGeneration();
  if (!current()) {
    onClose();
    return;
  }
  const res = await fetchServer(
    `${context.apiBase}/rpc/${procedure}`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        origin: "rakazo://",
        ...context.headers,
      },
      body: JSON.stringify({ json: input }),
      signal,
    },
    context.apiBase,
  ).catch((error: unknown) => {
    onClose();
    if (current() && !signal.aborted && isServerUnreachable(error)) noteServerReachable(false);
    throw error;
  });
  if (current()) noteServerReachable(!isUnreachableStatus(res.status));
  if (!res.ok || !res.body) {
    onClose();
    const refusal = (code?: string) =>
      httpError(`rpc ${procedure} failed (${res.status})`, res, code);
    if (res.status === 403 && res.body) {
      const deadline = requestDeadline(IDLE_TIMEOUT_MS, "Subscription response timed out", signal);
      try {
        const body = await readBoundedJsonResponse<{ json?: { code?: unknown } }>(
          res,
          MAX_RPC_RESPONSE_BYTES,
          deadline.signal,
        ).catch((error: unknown) => {
          if (deadline.signal.aborted) throw error;
          throw refusal();
        });
        if (body?.json?.code === "SPACE_PAUSED") throw refusal(body.json.code);
      } finally {
        deadline.dispose();
      }
    } else cancelResponseBody(res);
    throw refusal();
  }
  const reader = res.body.getReader();
  let finished = false;
  try {
    const decoder = new TextDecoder();
    let scratch: Uint8Array | undefined;
    let used = 0;
    let previousLf = false;
    const appendFrameBytes = (bytes: Uint8Array) => {
      const required = used + bytes.byteLength;
      if (!scratch || scratch.byteLength < required) {
        const capacity = Math.min(
          MAX_RPC_RESPONSE_BYTES,
          Math.max(required, scratch ? scratch.byteLength * 2 : 1024),
        );
        const grown = new Uint8Array(capacity);
        if (scratch && used) grown.set(scratch.subarray(0, used));
        scratch = grown;
      }
      scratch.set(bytes, used);
      used = required;
    };
    const emitFrame = (bytes: Uint8Array) => {
      const data = decoder
        .decode(bytes)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
      if (!data || data === "[DONE]") return;
      try {
        const parsed = JSON.parse(data) as { json?: ThreadEvent; error?: { message?: string } };
        const event = parsed.json ? read(parsed.json) : null;
        if (event) {
          if (!current()) {
            onClose();
            return;
          }
          onEvent(event);
        }
      } catch {
        // Malformed frames and callback errors do not interrupt the subscription.
      }
    };
    while (!signal.aborted) {
      // A half-open socket never reports done, so let the caller reconnect after silence.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const read = await Promise.race([
        reader.read().catch((error) => {
          if (current() && !signal.aborted && isServerUnreachable(error))
            noteServerReachable(false);
          throw error;
        }),
        new Promise<"idle" | "aborted">((resolve) => {
          timer = setTimeout(() => resolve("idle"), IDLE_TIMEOUT_MS);
          onAbort = () => resolve("aborted");
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }),
      ]).finally(() => {
        clearTimeout(timer);
        if (onAbort) signal.removeEventListener("abort", onAbort);
      });
      if (read === "idle" || read === "aborted") return;
      const { done, value } = read;
      if (done) {
        finished = true;
        break;
      }
      let start = 0;
      for (let index = 0; index < value.byteLength; index += 1) {
        if (used + index - start >= MAX_RPC_RESPONSE_BYTES) {
          throw new RangeError(`Thread SSE frame exceeds ${MAX_RPC_RESPONSE_BYTES} bytes`);
        }
        const isLf = value[index] === 10;
        if (previousLf && isLf) {
          let frame: Uint8Array = value.subarray(start, index + 1);
          if (used) {
            appendFrameBytes(frame);
            frame = scratch!.subarray(0, used);
          }
          if (signal.aborted) return;
          emitFrame(frame);
          used = 0;
          previousLf = false;
          start = index + 1;
        } else if (value[index] !== 13) {
          // Skip CR so \r\n\r\n ends a frame like \n\n.
          previousLf = isLf;
        }
      }
      if (start < value.byteLength) appendFrameBytes(value.subarray(start));
    }
  } finally {
    onClose();
    if (!finished) {
      try {
        void Promise.resolve(reader.cancel()).catch(() => undefined);
      } catch {
        // Cancellation is best-effort and must not delay releasing the reader.
      }
    }
    reader.releaseLock();
  }
}
