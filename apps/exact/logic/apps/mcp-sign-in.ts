import type { RpcOutput } from "@rakazo/contracts";
import { isLocalhostOrLoopbackIp } from "@rakazo/contracts";
import * as z from "zod";
import type { Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rpc, serverBase } from "../api/client.ts";
import { signInHash } from "../auth/session.ts";
import { forgetThread } from "../thread/thread-store.ts";

const McpCard = z.object({
  chatKind: z.string(),
  chatId: z.string(),
  botId: z.string(),
  threadId: z.string(),
  messageId: z.string(),
});
type McpCard = z.infer<typeof McpCard>;

const PendingSignIn = z.object({
  state: z.string(),
  base: z.string(),
  tokenHash: z.string(),
  space: z.string(),
  id: z.string(),
  card: McpCard.optional(),
  expiresAt: z.number(),
});
type PendingSignIn = z.infer<typeof PendingSignIn>;
type Request = { base: string; token: string | null; space: string };

// The server keeps a pending MCP exchange for ten minutes.
const SIGN_IN_LIFETIME_MS = 10 * 60_000;

function pendingSignIns(store: Store): PendingSignIn[] {
  try {
    const saved = z.array(PendingSignIn).safeParse(JSON.parse(store.get(KEPT.mcpSignIns) ?? "[]"));
    return saved.success ? saved.data.filter((entry) => entry.expiresAt > Date.now()) : [];
  } catch {
    return [];
  }
}

function saveSignIns(store: Store, entries: PendingSignIn[]): void {
  if (entries.length) store.set(KEPT.mcpSignIns, JSON.stringify(entries));
  else store.forget(KEPT.mcpSignIns);
}

function sameSession(store: Store, request: Pick<Request, "base" | "token">): boolean {
  return serverBase(store) === request.base && store.get(KEPT.token) === request.token;
}

export function mcpSignInRequest(store: Store, space: string): Request {
  return { base: serverBase(store), token: store.get(KEPT.token), space };
}

export async function mcpSignInUrl(
  store: Store,
  request: Request,
  id: string,
  started: RpcOutput<"mcp/oauth/begin">,
  native: boolean,
  card?: McpCard,
): Promise<string> {
  if (started.status !== "authorization_required") return "";
  const url = new URL(started.authorizationUrl);
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLocalhostOrLoopbackIp(url.hostname))
  )
    throw new Refusal("MCP sign-in needs a secure browser address.");
  const { base, space, token } = request;
  if (!token) return "";
  const tokenHash = native ? await signInHash(token) : "";
  if (!sameSession(store, request)) return "";
  if (native) {
    const pending = pendingSignIns(store).filter(
      (entry) =>
        entry.base === base &&
        entry.tokenHash === tokenHash &&
        (entry.space !== space || entry.id !== id),
    );
    saveSignIns(store, [
      ...pending,
      {
        state: started.sessionId,
        base,
        tokenHash,
        space,
        id,
        card,
        expiresAt: Date.now() + SIGN_IN_LIFETIME_MS,
      },
    ]);
  }
  return url.href;
}

export const mcpSignInSources: Pick<
  Sources,
  "signInMcpServer" | "connectFoundServer" | "finishMcpSignIn" | "cancelMcpSignIn"
> = {
  signInMcpServer: async ([space, id, native], store) => {
    let url = "";
    const request = mcpSignInRequest(store, space);
    const result = await reply(async () => {
      const started = await rpc(
        store,
        "mcp/oauth/begin",
        { serverId: id, ...(native ? { client: "exact" } : {}) },
        request,
      );
      if (started.status === "already_connected")
        throw new Refusal(
          "This server is already connected. Disconnect it first to sign in again.",
        );
      url = await mcpSignInUrl(store, request, id, started, native);
    });
    return { ...result, id, url };
  },

  connectFoundServer: async ([space, name, endpoint, native], store) => {
    let id = "";
    let url = "";
    const request = mcpSignInRequest(store, space);
    const result = await reply(async () => {
      const connected = await rpc(
        store,
        "mcp/servers/connect",
        { name, endpoint, ...(native ? { client: "exact" } : {}) },
        request,
      );
      if (!sameSession(store, request)) return;
      id = connected.server.id;
      url = await mcpSignInUrl(store, request, id, connected.signIn, native);
    });
    return { ...result, id, url };
  },

  finishMcpSignIn: async ([location], store) => {
    let destination = { id: "", space: "", chatKind: "", chatId: "" };
    const request = { base: serverBase(store), token: store.get(KEPT.token) };
    const { error } = await reply(async () => {
      const { base, token } = request;
      const params = new URL(location, "app:/").searchParams;
      const state = params.get("state");
      if (
        !token ||
        !state ||
        ["state", "code", "error"].some((key) => params.getAll(key).length > 1)
      )
        throw new Refusal("Start MCP sign-in again in Rakazo.");
      const tokenHash = await signInHash(token);
      if (!sameSession(store, request)) return;
      const entries = pendingSignIns(store);
      const pending = entries.find(
        (entry) => entry.state === state && entry.base === base && entry.tokenHash === tokenHash,
      );
      if (!pending) throw new Refusal("Start MCP sign-in again in Rakazo.");
      saveSignIns(
        store,
        entries.filter((entry) => entry !== pending),
      );
      const { id, space, card } = pending;
      destination = { id, space, chatKind: card?.chatKind ?? "", chatId: card?.chatId ?? "" };
      const code = params.get("code");
      if (!code && params.get("error") === "access_denied") return;
      if (!code || params.has("error")) throw new Refusal("MCP sign-in did not complete.");
      await rpc(
        store,
        "mcp/oauth/complete",
        { sessionId: state, code, state },
        { ...request, space, timeout: 40_000 },
      );
      if (card && sameSession(store, request)) {
        await rpc(
          store,
          "mcp/assignments/approve",
          { botId: card.botId, serverId: id, threadId: card.threadId, messageId: card.messageId },
          { ...request, space },
        );
        if (sameSession(store, request)) forgetThread(card.chatKind, card.chatId);
      }
    });
    return sameSession(store, request)
      ? { ...destination, error }
      : { id: "", space: "", chatKind: "", chatId: "", error: "" };
  },

  cancelMcpSignIn: ([space, id], store) => {
    saveSignIns(
      store,
      pendingSignIns(store).filter((entry) => entry.space !== space || entry.id !== id),
    );
    return { error: "" };
  },
};
