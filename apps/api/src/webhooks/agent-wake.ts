import { createHmac } from "node:crypto";
import { SecretStoreUnavailableError } from "@rakazo/adapter-kit";
import { fetchSafeHttpRequest, isBlockedHostname } from "@rakazo/adapters";
import type { MessageBlock } from "@rakazo/contracts";
import { abortableDelay } from "@rakazo/core";
import { hasValidBearerToken } from "@rakazo/core/node/secrets-guard";
import { readMessageBlocks } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { readBoundedBody } from "../http/http-body.js";
import type { AgentWakePayload } from "./agent-wake.prompt.js";
import { agentWakePrompt, parseAgentWakePayload } from "./agent-wake.prompt.js";
import type { WebhookDeps, WebhookSecretCache, WebhookTarget } from "./webhook-inbound.js";
import { deliverWebhookEvent, loadWebhookTarget } from "./webhook-inbound.js";

/**
 * Agent wake: a chat hub (or anything holding the bot's webhook key) mentions the bot, and the bot
 * itself answers in a normal turn of its chat, with who, where and what as the prompt. Unlike the
 * routine webhook it needs no routine. Off per bot until the owner turns on "Agent wake".
 */
export const AGENT_WAKE_PATH = "/api/v1/bots/:botId/wake";
export const AGENT_WAKE_MAX_BODY_BYTES = 48 * 1024;
const DEFAULT_PER_HOUR = 60;
const POLL_MS = 1_000;
const CALLBACK_WATCH_MS = 15 * 60_000;
const CALLBACK_TIMEOUT_MS = 15_000;
const REPLY_MAX_CHARS = 16_000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const WAITING = new Set(["waiting_input", "waiting_takeover"]);

export type AgentWakeConfig = {
  /** Wakes per bot per rolling hour (AGENT_WAKE_MAX_PER_HOUR). */
  perHour?: number;
  /**
   * Callback hosts allowed even though they are private or loopback (AGENT_WAKE_CALLBACK_HOSTS,
   * comma separated `host` or `host:port`). Anything else must resolve to a public address.
   */
  callbackHosts?: readonly string[];
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  fetch?: typeof globalThis.fetch;
  safeFetch?: typeof fetchSafeHttpRequest;
};

export type AgentWakeDeps = WebhookDeps & { config?: AgentWakeConfig };

export type AgentWakeStatus = "working" | "done" | "needs_approval" | "failed";

export type AgentWakeResult = {
  status: AgentWakeStatus;
  runId: string;
  /** Same as runId: lets a hub that polls `?thread=` keep working unchanged. */
  thread: string;
  reply?: string;
  error?: string;
};

export function agentWakeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AgentWakeConfig {
  const perHour = Number(env.AGENT_WAKE_MAX_PER_HOUR);
  return {
    ...(Number.isFinite(perHour) && perHour > 0 ? { perHour: Math.floor(perHour) } : {}),
    callbackHosts: (env.AGENT_WAKE_CALLBACK_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  };
}

/** Rolling-hour counter per bot, kept in memory like the per-IP auth limits. */
export class WakeRateLimiter {
  readonly #hits = new Map<string, number[]>();
  constructor(
    private readonly perHour: number,
    private readonly now: () => number,
  ) {}
  take(key: string): boolean {
    const now = this.now();
    const recent = (this.#hits.get(key) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= this.perHour) {
      this.#hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.#hits.set(key, recent);
    return true;
  }
}

/** `host` or `host:port` from the allow list matches the URL's host (and port when given). */
function allowListed(url: URL, hosts: readonly string[]): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return hosts.some((entry) => entry === host || entry === `${host}:${port}`);
}

/**
 * Checks a callback URL up front so a bad one fails the request instead of the reply. Private
 * and loopback targets need the allow list; the send re-checks DNS so a rebinding name is caught.
 */
export function checkCallbackUrl(
  value: string,
  hosts: readonly string[],
): { ok: true; url: URL; allowListed: boolean } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "callbackUrl is not a URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "callbackUrl must be http or https" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "callbackUrl must not contain credentials" };
  }
  if (allowListed(url, hosts)) return { ok: true, url, allowListed: true };
  if (isBlockedHostname(url.hostname.replace(/^\[|\]$/g, ""))) {
    return {
      ok: false,
      error:
        "callbackUrl points at a private or loopback address; add it to AGENT_WAKE_CALLBACK_HOSTS",
    };
  }
  return { ok: true, url, allowListed: false };
}

function blockText(blocks: MessageBlock[]): string {
  return blocks
    .flatMap((block) =>
      block.kind === "text" && typeof (block as { text?: unknown }).text === "string"
        ? [(block as { text: string }).text]
        : [],
    )
    .join("\n")
    .trim();
}

/** Where the run stands, and its reply once it is done. */
export async function agentWakeResult(
  deps: Pick<WebhookDeps, "prisma">,
  bot: { id: string; spaceId: string },
  runId: string,
): Promise<AgentWakeResult | null> {
  const run = await deps.prisma.run.findFirst({
    where: { id: runId, botId: bot.id, spaceId: bot.spaceId, trigger: "webhook" },
    select: { id: true, status: true, error: true },
  });
  if (!run) return null;
  const base = { runId: run.id, thread: run.id };
  if (WAITING.has(run.status)) return { ...base, status: "needs_approval" };
  if (!TERMINAL.has(run.status)) return { ...base, status: "working" };
  if (run.status !== "completed") {
    return {
      ...base,
      status: "failed",
      error: run.status === "cancelled" ? "cancelled" : "run failed",
    };
  }
  const messages = await deps.prisma.message.findMany({
    where: { runId: run.id, role: "bot" },
    select: { id: true, blocks: true },
    orderBy: { seq: "asc" },
  });
  const read = messages.map((message) => readMessageBlocks(message));
  // Ask answers are typed privately in the app: a reply that used one (or lost blocks, and so
  // may have) is not handed outside, the same rule chat-app replies follow.
  if (
    read.some(
      ({ blocks, intact }) =>
        !intact || blocks.some((b) => b.kind === "ask" && b.status === "answered"),
    )
  ) {
    return { ...base, status: "done", reply: "" };
  }
  const reply = read
    .map(({ blocks }) => blockText(blocks))
    .filter(Boolean)
    .join("\n\n")
    .slice(0, REPLY_MAX_CHARS);
  return { ...base, status: "done", reply };
}

async function waitForResult(
  deps: Pick<WebhookDeps, "prisma">,
  bot: { id: string; spaceId: string },
  runId: string,
  ms: number,
  config: AgentWakeConfig,
): Promise<AgentWakeResult> {
  const now = config.now ?? Date.now;
  const sleep = config.sleep ?? ((t: number) => abortableDelay(t));
  const until = now() + ms;
  for (;;) {
    const result = await agentWakeResult(deps, bot, runId);
    if (!result) return { status: "failed", runId, thread: runId, error: "run not found" };
    if (result.status !== "working" || now() >= until) return result;
    await sleep(POLL_MS);
  }
}

/** Signs `timestamp.body` with the bot's webhook key so the hub can tell the callback is real. */
export function signAgentWakeCallback(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export async function sendAgentWakeCallback(
  config: AgentWakeConfig,
  target: { url: URL; allowListed: boolean },
  secret: string,
  payload: Record<string, unknown>,
): Promise<number> {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor((config.now ?? Date.now)() / 1000));
  const headers = {
    "content-type": "application/json",
    "x-agent-wake-timestamp": timestamp,
    "x-agent-wake-signature": signAgentWakeCallback(secret, timestamp, body),
  };
  if (target.allowListed) {
    const res = await (config.fetch ?? fetch)(target.url.href, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
    });
    await bestEffort("discard agent wake callback response", res.body?.cancel());
    return res.status;
  }
  const res = await (config.safeFetch ?? fetchSafeHttpRequest)(
    target.url.href,
    { method: "POST", headers, body },
    { timeoutMs: CALLBACK_TIMEOUT_MS, maxBytes: 4_096 },
  );
  return res.status;
}

async function watchAndCallBack(
  deps: AgentWakeDeps,
  target: WebhookTarget,
  runId: string,
  payload: AgentWakePayload,
  callback: { url: URL; allowListed: boolean },
  config: AgentWakeConfig,
  first?: AgentWakeResult,
): Promise<void> {
  const result =
    first && first.status !== "working"
      ? first
      : await waitForResult(deps, target.bot, runId, CALLBACK_WATCH_MS, config);
  try {
    await sendAgentWakeCallback(config, callback, target.expected, {
      botId: target.bot.id,
      room: payload.room,
      messageId: payload.messageId,
      ...result,
    });
  } catch (error) {
    getLogger().warn("agent wake callback failed", { runId, error: (error as Error).message });
  }
}

function respond(c: Context, result: AgentWakeResult) {
  return c.json(
    result,
    result.status === "working" || result.status === "needs_approval" ? 202 : 200,
  );
}

export function mountAgentWakeRoutes(app: Hono, deps: AgentWakeDeps) {
  const secretCache: WebhookSecretCache = new Map();
  const config = deps.config ?? agentWakeConfigFromEnv();
  const limiter = new WakeRateLimiter(config.perHour ?? DEFAULT_PER_HOUR, config.now ?? Date.now);
  const callbackHosts = config.callbackHosts ?? [];

  /** The bot, if the bearer is its webhook key and its owner turned agent wake on. */
  const authorize = async (c: Context) => {
    let target: WebhookTarget | null;
    try {
      target = await loadWebhookTarget(deps, secretCache, c.req.param("botId") ?? "");
    } catch (error) {
      if (error instanceof SecretStoreUnavailableError)
        return { error: c.json({ error: "Service unavailable" }, 503) };
      throw error;
    }
    // One 401 for unknown bot, no key, wrong key and wake off, so neither bots nor settings leak.
    if (!target || !hasValidBearerToken(c.req.header("authorization"), target.expected)) {
      return { error: c.json({ error: "Unauthorized" }, 401) };
    }
    const bot = await deps.prisma.bot.findUnique({
      where: { id: target.bot.id },
      select: { name: true, agentWakeEnabled: true },
    });
    if (!bot?.agentWakeEnabled) return { error: c.json({ error: "Unauthorized" }, 401) };
    return { target, name: bot.name };
  };

  app.post(AGENT_WAKE_PATH, async (c) => {
    const raw = await readBoundedBody(c.req.raw, AGENT_WAKE_MAX_BODY_BYTES);
    if (raw === null) return c.json({ error: "Payload too large" }, 413);
    const auth = await authorize(c);
    if ("error" in auth) return auth.error;
    const { target } = auth;

    const parsed = parseAgentWakePayload(raw);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const payload = parsed.payload;
    const callback = payload.callbackUrl
      ? checkCallbackUrl(payload.callbackUrl, callbackHosts)
      : null;
    if (callback && !callback.ok) return c.json({ error: callback.error }, 400);

    if (!limiter.take(target.bot.id)) {
      c.header("retry-after", "60");
      return c.json({ error: "Too many wakes for this bot; try again later" }, 429);
    }

    const prompt = agentWakePrompt(payload, auth.name);
    const sent = await deliverWebhookEvent(deps, target, {
      prompt,
      routines: [],
      source: "webhook",
      // The hub's message id: a retried delivery lands once.
      idempotencyKey: `agent-wake:${payload.room}:${payload.messageId}`,
      // A mention should not wait behind a long chat turn, the way a chat-app wake does not.
      allowParallelRun: true,
    });
    if (!sent.runId) {
      // Byte-identical retry of a delivery that already started a run, or nothing to run.
      return c.json({ status: "working", runId: "", thread: "", messageId: sent.messageId }, 202);
    }

    const first = payload.wait
      ? await waitForResult(deps, target.bot, sent.runId, payload.wait * 1000, config)
      : { status: "working" as const, runId: sent.runId, thread: sent.runId };
    if (callback?.ok) {
      void watchAndCallBack(deps, target, sent.runId, payload, callback, config, first);
    }
    return respond(c, first);
  });

  // Status of one wake: `/wake/<runId>`, or `/wake?thread=<runId>` for hubs that poll that way.
  const status = async (c: Context, runId: string | undefined) => {
    const auth = await authorize(c);
    if ("error" in auth) return auth.error;
    if (!runId) return c.json({ error: "runId is required" }, 400);
    const result = await agentWakeResult(deps, auth.target.bot, runId);
    if (!result) return c.json({ error: "Not found" }, 404);
    return respond(c, result);
  };
  app.get(AGENT_WAKE_PATH, (c) => status(c, c.req.query("thread") ?? c.req.query("runId")));
  app.get(`${AGENT_WAKE_PATH}/:runId`, (c) => status(c, c.req.param("runId")));
}
