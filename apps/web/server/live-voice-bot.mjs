import { randomUUID } from "node:crypto";
import { deadlineSignal, withAbort } from "@rakazo/core/async";

const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 10_000;
const REPLY_TIMEOUT_MS = 90_000;
const MAX_EVENT_CHARS = 1024 * 1024;
const MAX_SPOKEN_CHARS = 3_000;
const WORKING = new Set(["queued", "leased", "running"]);
const WAITING = new Set(["waiting_input", "waiting_takeover"]);
const CHECK_CHAT = "请在 Rakazo 聊天里处理待确认事项，再继续通话。";
const REPLY_IN_CHAT = "这次回复会留在 Rakazo 聊天里。";
const NO_REPLY = "机器人没有返回可朗读的文字，请查看 Rakazo 聊天。";

function apiBase(value, hosted) {
  const url = URL.parse(value ?? "");
  const clean = url && url.href === `${url.origin}/`;
  if (hosted) {
    if (!clean || (url.protocol !== "http:" && url.protocol !== "https:")) {
      throw new Error("Rakazo API 必须使用 HTTP 或 HTTPS 源地址。");
    }
  } else if (!clean || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Rakazo API 必须使用本机 HTTP 地址，例如 http://127.0.0.1:3100。");
  }
  return url.origin;
}

function validId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 200 && !/\s/u.test(value);
}

function postedMessage(event) {
  if (event.type !== "thread.message.created" || !event.payload) return undefined;
  return event.payload;
}

function spokenText(blocks) {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((block) => block?.kind === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .slice(0, MAX_SPOKEN_CHARS)
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, " 代码已留在聊天里。 ")
    .replace(/!?\[([^\]\n]*)\]\([^\n)]*\)/g, "$1")
    .replace(/https?:\/\/[^\s<>]+/giu, " 链接 ")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*])\s+/gm, "")
    .replace(/[`*_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function* threadEvents(body, signal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { value, done } = await withAbort(reader.read(), signal);
      signal.throwIfAborted();
      pending += decoder.decode(value, { stream: !done });
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop();
      if (done && pending) frames.push(pending);
      if (pending.length > MAX_EVENT_CHARS) throw new Error("Rakazo 事件超出限制。");
      for (const frame of frames) {
        if (frame.length > MAX_EVENT_CHARS) throw new Error("Rakazo 事件超出限制。");
        const lines = frame.split(/\r?\n/);
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data || data === "[DONE]") continue;
        const parsed = JSON.parse(data);
        if (parsed?.error || lines.some((line) => line === "event: error"))
          throw new Error("无法继续读取 Rakazo 聊天。请检查登录状态。");
        if (parsed?.json && typeof parsed.json.type === "string") yield parsed.json;
      }
      if (done) return;
    }
  } finally {
    const cancelled = reader.cancel();
    reader.releaseLock();
    void Promise.allSettled([cancelled]);
  }
}

export function createLiveVoiceBot({
  apiOrigin,
  cookie,
  spaceId,
  botId,
  hosted = false,
  request = fetch,
}) {
  const origin = apiBase(apiOrigin, hosted);
  if (typeof cookie !== "string" || !cookie.trim()) throw new Error("请先登录 Rakazo。");
  if (!validId(spaceId) || !validId(botId)) throw new Error("请在 Rakazo 里重新选择这个机器人。");
  const headers = new Headers({
    "content-type": "application/json",
    cookie,
    "x-rakazo-space-id": spaceId,
  });
  let authorizedThread;
  let writes = Promise.resolve();

  async function rpc(procedure, input, signal, stream = false) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set("accept", stream ? "text/event-stream" : "application/json");
    signal.throwIfAborted();
    const response = await withAbort(
      request(`${origin}/rpc/threads/${procedure}`, {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ json: { botId, ...input } }),
        redirect: "error",
        signal,
      }),
      signal,
    );
    if (!response.ok) {
      if (response.body) void Promise.allSettled([response.body.cancel()]);
      if ([401, 403, 404].includes(response.status))
        throw new Error("登录已失效，或当前空间无法访问这个机器人。");
      throw new Error(`Rakazo 聊天请求失败（HTTP ${response.status}）。请查看聊天。`);
    }
    if (stream) {
      if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream"))
        throw new Error("Rakazo 没有返回聊天事件。");
      return response.body;
    }
    const body = await withAbort(response.json(), signal);
    return body?.json;
  }

  async function authorize(signal) {
    const head = await rpc("head", {}, deadlineSignal(READ_TIMEOUT_MS, signal));
    if (!validId(head?.threadId) || !Number.isSafeInteger(head.cursor) || head.cursor < -1)
      throw new Error("无法读取此机器人的 Rakazo 聊天。");
    if (authorizedThread && authorizedThread !== head.threadId)
      throw new Error("Rakazo 聊天已切换。请从聊天重新开始通话。");
    authorizedThread = head.threadId;
    return head;
  }

  async function submit(text, signal) {
    signal.throwIfAborted();
    if (!authorizedThread) await authorize(signal);
    const snapshot = await rpc("get", {}, deadlineSignal(READ_TIMEOUT_MS, signal));
    if (snapshot?.threadId !== authorizedThread || !Number.isSafeInteger(snapshot.cursor))
      throw new Error("Rakazo 聊天已切换。请从聊天重新开始通话。");
    const visibleRuns = [snapshot.run, ...(snapshot.activeRuns ?? [])].filter(Boolean);
    if (visibleRuns.some((run) => WAITING.has(run.status))) return { notice: CHECK_CHAT };
    const active = visibleRuns.find((run) => run.botId === botId && WORKING.has(run.status));
    const callId = randomUUID();
    const clientNonce = `call:${callId}:${randomUUID()}`;
    signal.throwIfAborted();
    // An interrupt may stop waiting for a result, while the POST is already committing.
    // Keep that write in order with the next spoken turn until its request settles.
    const receipt = await rpc(
      active ? "followUp" : "send",
      { text, clientNonce },
      deadlineSignal(WRITE_TIMEOUT_MS),
    );
    if (active ? receipt?.ok !== true : !validId(receipt?.runId))
      throw new Error("Rakazo 没有确认这条语音消息。请查看聊天。");
    return {
      threadId: snapshot.threadId,
      cursor: snapshot.cursor,
      callId,
      active,
      receipt,
    };
  }

  async function readReply(turn, signal) {
    const body = await rpc("subscribe", { cursor: turn.cursor }, signal, true);
    let user;
    let runId;
    let mayReadReply = false;
    let answer = "";
    for await (const event of threadEvents(body, signal)) {
      if (
        event.threadId !== turn.threadId ||
        event.spaceId !== spaceId ||
        event.botId !== botId ||
        !Number.isSafeInteger(event.seq) ||
        event.seq <= turn.cursor
      )
        continue;
      if (event.type === "thread.cleared") throw new Error("Rakazo 聊天已清空。");
      const message = postedMessage(event);
      if (!user && message?.role === "user" && message.callId === turn.callId) {
        user = message;
        if (!validId(event.runId) || !validId(message.messageId)) return REPLY_IN_CHAT;
        runId = event.runId;
        if (runId === turn.active?.id) {
          // Follow-up can target a shared chat whose busy run belongs to another member.
          if (!message.author?.id || message.author.id !== turn.active.userId) return REPLY_IN_CHAT;
        } else if (
          !turn.active &&
          runId === turn.receipt.runId &&
          // If a run became busy after the snapshot, the send returns its ID but omits this entry.
          message.runIds?.includes(runId)
        ) {
          mayReadReply = true;
        } else return REPLY_IN_CHAT;
        continue;
      }
      if (!user || event.runId !== runId) continue;
      if (event.type === "run.waiting_input" || event.type === "computer.takeover.requested")
        return CHECK_CHAT;
      if (event.type === "run.steering.claimed") {
        // A shared run may claim another chat's input or several messages together.
        const ids = event.payload?.messageIds;
        if (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== user.messageId)
          return REPLY_IN_CHAT;
        mayReadReply = true;
      }
      if (event.type === "run.failed") throw new Error("机器人运行失败，请查看 Rakazo 聊天。");
      if (event.type === "run.cancelled") return "这次机器人运行已取消。";
      if (event.type === "run.completed") return mayReadReply ? answer || NO_REPLY : REPLY_IN_CHAT;
      if (mayReadReply && message?.role === "bot") {
        const blocks = Array.isArray(message.blocks) ? message.blocks : [];
        if (blocks.some((block) => block?.kind === "ask" && block.status !== "answered"))
          return CHECK_CHAT;
        answer = spokenText(blocks);
      }
    }
    return REPLY_IN_CHAT;
  }

  async function run({ text, signal }) {
    if (typeof text !== "string" || !text.trim()) return "";
    const wait = deadlineSignal(REPLY_TIMEOUT_MS, signal);
    const submitted = writes.then(() => submit(text.trim(), wait));
    writes = Promise.allSettled([submitted]);
    try {
      const turn = await withAbort(submitted, wait);
      return turn.notice ?? (await readReply(turn, wait));
    } catch (error) {
      if (wait.aborted && !signal?.aborted) return REPLY_IN_CHAT;
      throw error;
    }
  }

  return { authorize, run };
}
