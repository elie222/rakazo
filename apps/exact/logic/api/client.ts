import type { RpcInput, RpcOutput, RpcPath } from "@rakazo/contracts";
import { isLoopbackAddress, normalizeServerUrl } from "@rakazo/contracts/network-host";
import type { SavedServerHeaders } from "@rakazo/contracts/server-headers";
import {
  parseSavedServerHeaders,
  serverRequestWithHeaders,
} from "@rakazo/contracts/server-headers";
import type { Store } from "../../app.contract.d.ts";

/** Names kept in the platform's secret store; each needs a `secret.keep` grant. */
export const KEPT = {
  token: "session.token",
  callLifecycle: "voice-call.lifecycle",
  callSounds: "voice-call.sounds",
  callWaitingSound: "voice-call.waiting-sound",
  callGreeting: "voice-call.greeting",
  callAutoLanguage: "voice-call.auto-language",
  deviceBotVoices: "device-voice.bots",
  server: "session.server",
  serverHeaders: "session.server-headers",
  profile: "session.profile",
  space: "session.space",
  chats: "session.chats",
  organizationSpaces: "session.organization-spaces",
  // The provider sign-in this app started, which only its own return may finish.
  providerSignIn: "session.provider-sign-in",
  mcpSignIns: "session.mcp-sign-ins",
  calendarSignIn: "session.calendar-sign-in",
} as const;

const DEFAULT_SERVER: string = import.meta.env.RAKAZO_API_URL ?? "http://127.0.0.1:3100";
const RPC_TIMEOUT_MS = 8_000;
// The server trusts this origin for native clients, as the mobile app sends it.
const NATIVE_ORIGIN = "rakazo://";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    /** The refusal's `data.reason`, for the refusals that name one. */
    readonly reason = "",
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function serverBase(store: Store): string {
  return store.get(KEPT.server) ?? DEFAULT_SERVER;
}

/** Require an origin the app's network grants can reach. */
export function normalizeServer(text: string): string {
  const base = normalizeServerUrl(text);
  if (!base) return "";
  const { protocol, hostname } = new URL(base);
  if (protocol === "http:" && hostname !== "localhost" && !isLoopbackAddress(hostname)) {
    throw new Refusal("Use HTTPS for a server outside this device.");
  }
  return base;
}

export function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401;
}

/** The build bakes first answers with no network; those must fail the bake, not be answered. */
export function rethrowBake(error: unknown): void {
  if ((error as { code?: string } | null)?.code === "bake") throw error;
}

/** A refusal the app itself words, shown to the person as written. */
export class Refusal extends Error {}

function errorText(error: unknown): string {
  if (error instanceof ApiError || error instanceof Refusal) return error.message;
  return "Something went wrong. Try again.";
}

type Reply = { error: string };

/** A write's outcome as a shaped reply, so the screen that sent it can stay open and say why. */
export async function reply(work: () => Promise<void>): Promise<Reply> {
  try {
    await work();
    return { error: "" };
  } catch (error) {
    rethrowBake(error);
    return { error: errorText(error) };
  }
}

/** Sends an invite, answering with its link (and whether it was emailed) or why it failed. */
export async function invited(
  work: () => Promise<{ url: string; emailed: boolean }>,
): Promise<Reply & { url: string; emailed: boolean }> {
  let sent = { url: "", emailed: false };
  const { error } = await reply(async () => {
    sent = await work();
  });
  return { error, ...sent };
}

type RequestOptions = {
  base?: string;
  token?: string | null;
  space?: string | null;
  /** For a call that carries a file, which takes longer than the rest. */
  timeout?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  maxResponseBytes?: number;
};

function requestHeaders(
  store: Store,
  options: RequestOptions,
  saved: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...saved, "content-type": "application/json" };
  if (exactHost() === "native") headers.origin = NATIVE_ORIGIN;
  const token = options.token === undefined ? store.get(KEPT.token) : options.token;
  if (token) headers.authorization = `Bearer ${token}`;
  const space = options.space === undefined ? store.get(KEPT.space) : options.space;
  if (space) headers["x-rakazo-space-id"] = space;
  return { ...headers, ...options.headers };
}

/**
 * The headers this device saved for the server at `url`, and the redirect rule that keeps them
 * there. Both are empty for another origin, so a request to anything else is unchanged.
 */
function savedHeadersFor(
  store: Store,
  url: string,
): { headers: Record<string, string>; redirect: "error" | null } {
  return serverRequestWithHeaders(keptServerHeaders(store), url);
}

/** The headers one server was given, kept for the origin they were entered for. */
export function keptServerHeaders(store: Store): SavedServerHeaders | null {
  const kept = store.get(KEPT.serverHeaders);
  if (!kept) return null;
  try {
    return parseSavedServerHeaders(JSON.parse(kept));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return null;
  }
}

type ErrorDetail = { message?: unknown; code?: unknown; data?: Record<string, unknown> };

type ErrorBody = ErrorDetail & { json?: ErrorDetail };

async function failure(response: Response): Promise<ApiError> {
  let body: ErrorBody = {};
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    // A proxy's error page has no JSON; the status still says what happened.
  }
  const detail = body.json ?? body;
  const message =
    typeof detail.message === "string" && detail.message
      ? detail.message
      : `The server answered ${response.status}.`;
  const reason = detail.data?.reason;
  return new ApiError(
    message,
    response.status,
    typeof detail.code === "string" ? detail.code : "",
    typeof reason === "string" ? reason : "",
    detail.data,
  );
}

/** One RPC call: `POST {server}/rpc/<path>` with the `{json}` envelope both ways. */
export function rpc<Path extends RpcPath>(
  store: Store,
  path: Path,
  input: RpcInput<Path>,
  options: RequestOptions = {},
): Promise<RpcOutput<Path>> {
  return rpcRequest(store, path, () => ({ body: JSON.stringify({ json: input ?? {} }) }), options);
}

export function rpcFromFile<Path extends RpcPath>(
  store: Store,
  path: Path,
  bodyPath: string,
  options: RequestOptions,
): Promise<RpcOutput<Path>> {
  return rpcRequest(store, path, () => ({ exactBodyFrom: bodyPath }), options);
}

async function rpcRequest<Path extends RpcPath>(
  store: Store,
  path: Path,
  body: () => Pick<RequestInit, "body" | "exactBodyFrom">,
  options: RequestOptions,
): Promise<RpcOutput<Path>> {
  let response: Response;
  const url = `${options.base ?? serverBase(store)}/rpc/${path}`;
  const saved = savedHeadersFor(store, url);
  try {
    response = await fetch(url, {
      method: "POST",
      headers: requestHeaders(store, options, saved.headers),
      ...body(),
      exactTimeout: options.timeout ?? RPC_TIMEOUT_MS,
      ...(saved.redirect ? { redirect: saved.redirect } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    rethrowBake(error);
    throw new ApiError("Can’t reach the server.", 0, "UNREACHABLE");
  }
  if (!response.ok) throw await failure(response);
  return ((await response.json()) as { json: RpcOutput<Path> }).json;
}

/** A raw HTTP route scoped to the signed-in account. */
export function accountRequest(
  store: Store,
  path: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: unknown },
  options: RequestOptions = {},
): Promise<Response> {
  return serverRequest(store, path, init, { ...options, space: null });
}

export async function serverRequest(
  store: Store,
  path: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    body?: unknown;
    exactBodyFrom?: string;
    exactBodyTo?: string;
    redirect?: RequestRedirect;
  },
  options: RequestOptions = {},
): Promise<Response> {
  const url = `${options.base ?? serverBase(store)}${path}`;
  const saved = savedHeadersFor(store, url);
  try {
    return await fetch(url, {
      method: init.method,
      headers: requestHeaders(store, options, saved.headers),
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.exactBodyFrom ? { exactBodyFrom: init.exactBodyFrom } : {}),
      ...(init.exactBodyTo ? { exactBodyTo: init.exactBodyTo } : {}),
      ...(saved.redirect
        ? { redirect: saved.redirect }
        : init.redirect
          ? { redirect: init.redirect }
          : {}),
      ...(options.maxResponseBytes === undefined
        ? {}
        : { exactIndependentHttp: { maxResponseBytes: options.maxResponseBytes } }),
      exactTimeout: options.timeout ?? RPC_TIMEOUT_MS,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    rethrowBake(error);
    throw new ApiError("Can’t reach the server.", 0, "UNREACHABLE");
  }
}

/** A Better Auth route: raw JSON both ways, no envelope. */
export async function auth<Body>(
  store: Store,
  route: string,
  init: { method: "GET" | "POST"; body?: unknown },
  options: RequestOptions = {},
): Promise<{ body: Body; headers: Headers }> {
  const response = await accountRequest(store, `/api/auth/${route}`, init, options);
  if (!response.ok) throw await failure(response);
  return { body: (await response.json()) as Body, headers: response.headers };
}

export type LiveEnd = { status: number; message: string };

/**
 * A live RPC stream as a resource's answer. Each server event is folded by `onEvent`, the end of
 * the stream by `onEnd`, and `value` is what the resource shows after either.
 */
export function rpcStream<Path extends RpcPath, Value>(
  store: Store,
  path: Path,
  input: RpcInput<Path>,
  handlers: {
    onEvent: (event: Record<string, unknown>) => void;
    onEnd: (end: LiveEnd) => void;
    value: () => Value;
  },
  options: Pick<RequestOptions, "space"> = {},
): Promise<Value> {
  const url = `${serverBase(store)}/rpc/${path}`;
  const saved = savedHeadersFor(store, url);
  return fetch(url, {
    method: "POST",
    headers: { ...requestHeaders(store, options, saved.headers), accept: "text/event-stream" },
    body: JSON.stringify({ json: input ?? {} }),
    ...(saved.redirect ? { redirect: saved.redirect } : {}),
    exactStream: (event) => {
      let json: Record<string, unknown> | undefined;
      if (typeof event.data === "string" && event.data) {
        try {
          json = (JSON.parse(event.data) as { json?: Record<string, unknown> })?.json;
        } catch {
          // A frame that is not JSON carries nothing to apply.
        }
      }
      if (event.type === "error") {
        // A refused HTTP request supplies its status on the event; an oRPC error after the stream
        // opens carries it inside the payload instead.
        handlers.onEnd({
          status: Number(event.status || json?.status || 0),
          message: String(event.message ?? json?.message ?? ""),
        });
      } else if (
        json?.type !== "heartbeat" &&
        (typeof json?.type === "string" || typeof json?.kind === "string")
      ) {
        handlers.onEvent(json);
      }
      return handlers.value();
    },
  });
}
