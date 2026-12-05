import type { McpServer, McpServerConfigInput } from "@rakazo/contracts";
import { McpStdioFilesSchema, mcpServerConnection } from "@rakazo/contracts";
import type { McpServerAccess } from "@rakazo/core/app-catalog";
import {
  deriveMcpSlug,
  mcpHeaderEditValid,
  mcpOAuthClientInput,
  mcpServerHeaders,
  sameMcpServerAccess,
} from "@rakazo/core/app-catalog";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";
import { serverStatus } from "./owned.ts";

type Draft = Parameters<Sources["addMcpServer"]>[0][1];
type Page = Result<"mcpServerPage">;

const NO_PAGE: Page = {
  loaded: false,
  found: false,
  id: "",
  name: "",
  slug: "",
  revision: 0,
  enabled: false,
  remote: true,
  transport: "streamable_http",
  endpoint: "",
  command: "",
  envKeys: [],
  fileKeys: [],
  hasArgs: false,
  hasSecret: false,
  headerName: "Authorization",
  hasHeader: false,
  oauthClientId: "",
  verbatim: false,
  status: "",
  tone: "",
  problem: "",
  checking: false,
  signedIn: false,
  canSignIn: false,
  manageable: true,
  organization: false,
  allBots: true,
  botIds: [],
  bots: [],
};

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** `NAME=value` lines. A stored name left with no value keeps what is stored. */
function envOf(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const at = trimmed.indexOf("=");
    const name = (at < 0 ? trimmed : trimmed.slice(0, at)).trim();
    if (!ENV_NAME.test(name)) throw new Refusal(`${name} is not a variable name.`);
    if (name in env) throw new Refusal(`${name} is listed twice.`);
    env[name] = at < 0 ? "" : trimmed.slice(at + 1);
  }
  return env;
}

function filesOf(
  draft: Draft,
  env: Record<string, string>,
  storedKeys: readonly string[],
): Record<string, string> {
  const entries: [string, string][] = [];
  const names = new Set(Object.keys(env));
  for (const file of draft.files) {
    const name = file.name.trim();
    if (!name && !file.contents) continue;
    if (!ENV_NAME.test(name)) throw new Refusal("Enter an environment variable for each file.");
    if (names.has(name)) throw new Refusal(`${name} is listed twice.`);
    if (!file.contents && (file.storedName !== name || !storedKeys.includes(name)))
      throw new Refusal(`Enter file contents for ${name}.`);
    names.add(name);
    entries.push([name, file.contents]);
  }
  const parsed = McpStdioFilesSchema.safeParse(Object.fromEntries(entries));
  if (!parsed.success) throw new Refusal(parsed.error.issues[0].message);
  return parsed.data;
}

/** The settings a draft saves. Blank secrets keep what `editing` stores. */
function configOf(draft: Draft, editing: McpServer | null): McpServerConfigInput {
  const name = draft.name.trim();
  if (!name) throw new Refusal("Give the server a name.");
  const base = {
    slug: editing?.slug ?? deriveMcpSlug(name),
    name,
    description: editing?.description ?? "",
    enabled: editing?.enabled ?? true,
    verbatimResults: draft.verbatim,
    secret: draft.token.trim() || undefined,
  };
  const client = mcpOAuthClientInput({
    clientId: draft.clientId,
    clientSecret: draft.clientSecret,
    scope: draft.scope,
    params: draft.params,
  });
  if (draft.transport === "stdio") {
    const command = draft.command.trim();
    if (!command) throw new Refusal("Add a stdio command.");
    if (client && !draft.issuer.trim()) throw new Refusal("Add the authorization server.");
    const env = envOf(draft.env);
    return {
      ...base,
      transport: "stdio",
      command,
      args: draft.args.split(/\s+/).filter(Boolean),
      env,
      files: draft.filesEdited ? filesOf(draft, env, editing?.fileKeys ?? []) : undefined,
      oauthClient: client ? { ...client, authorizationServer: draft.issuer.trim() } : undefined,
    };
  }
  const endpoint = draft.endpoint.trim();
  if (!endpoint.startsWith("https://")) throw new Refusal("Use an HTTPS address.");
  const storedKeys = editing?.headerKeys ?? [];
  if (!mcpHeaderEditValid(storedKeys, draft.headerName, draft.headerValue))
    throw new Refusal("Enter a value for the renamed header.");
  return {
    ...base,
    transport: draft.transport === "sse" ? "sse" : "streamable_http",
    endpoint,
    headers: mcpServerHeaders({ storedKeys, name: draft.headerName, value: draft.headerValue }),
    oauthClient: client,
  };
}

function accessOf(draft: Draft): McpServerAccess {
  return draft.access === "chosen"
    ? { allBots: false, botIds: draft.botIds }
    : { allBots: true, botIds: [] };
}

async function serverOf(store: Store, spaceId: string, id: string): Promise<McpServer> {
  const servers = await rpc(store, "mcp/servers/list", undefined, { space: spaceId });
  const server = servers.find((entry) => entry.id === id);
  if (!server) throw new Refusal("This server was removed.");
  return server;
}

/** Whether a saved draft changes anything but who can use the server. */
function settingsChanged(draft: Draft, server: McpServer): boolean {
  return (
    draft.name.trim() !== server.name ||
    draft.transport !== server.transport ||
    draft.endpoint.trim() !== (server.endpoint ?? "") ||
    draft.command.trim() !== (server.command ?? "") ||
    Boolean(draft.args.trim()) ||
    draft.env.trim() !== server.envKeys.map((key) => `${key}=`).join("\n") ||
    (draft.transport === "stdio" && draft.filesEdited) ||
    Boolean(draft.token.trim()) ||
    Boolean(draft.headerValue.trim()) ||
    (draft.headerName.trim() || "Authorization") !== (server.headerKeys[0] ?? "Authorization") ||
    Boolean(draft.clientId.trim()) ||
    draft.verbatim !== server.verbatimResults
  );
}

/** A sign-in started on the server's own web callback, which finishes it. */
function signInUrl(signIn: { status: string; authorizationUrl?: string }): string {
  if (signIn.status === "already_connected")
    throw new Refusal("This server is already connected. Disconnect it first to sign in again.");
  return signIn.authorizationUrl ?? "";
}

export const mcpServerSources: Pick<
  Sources,
  | "mcpServerPage"
  | "addMcpServer"
  | "saveMcpServer"
  | "testMcpServer"
  | "removeMcpServer"
  | "signInMcpServer"
  | "signOutMcpServer"
  | "connectFoundServer"
  | "checkMcpServer"
> = {
  mcpServerPage: async ([spaceId, id], store) => {
    if (!spaceId) return NO_PAGE;
    const scope = { space: spaceId };
    const [servers, bots, assignments] = await Promise.all([
      id ? rpc(store, "mcp/servers/list", undefined, scope) : Promise.resolve([]),
      rpc(store, "bots/list", undefined, scope),
      id ? rpc(store, "mcp/assignments/all", undefined, scope) : Promise.resolve([]),
    ]);
    const active = bots.filter((bot) => !bot.archivedAt);
    const choices = active.map((bot) => ({ key: bot.id, title: bot.name }));
    if (!id) return { ...NO_PAGE, loaded: true, bots: choices };
    const server = servers.find((entry) => entry.id === id);
    if (!server) return { ...NO_PAGE, loaded: true, id, bots: choices };
    const state = mcpServerConnection(server);
    const { label, tone } = serverStatus(server);
    const manageable = server.manageable !== false;
    const remote = server.transport !== "stdio";
    return {
      loaded: true,
      found: true,
      id,
      name: server.name,
      slug: server.slug,
      revision: server.revision,
      enabled: server.enabled,
      remote,
      transport: server.transport,
      endpoint: server.endpoint ?? "",
      command: server.command ?? "",
      envKeys: [...server.envKeys],
      fileKeys: server.fileKeys ?? [],
      hasArgs: server.hasArgs,
      hasSecret: server.hasSecret,
      headerName: server.headerKeys[0] ?? "Authorization",
      hasHeader: server.headerKeys.length > 0,
      oauthClientId: server.oauthClientId ?? "",
      verbatim: server.verbatimResults,
      status: label,
      tone,
      problem: state === "not_working" ? (server.health.message ?? "") : "",
      checking: server.health.status === "installing",
      signedIn: server.oauthStatus === "connected",
      canSignIn:
        manageable &&
        server.enabled &&
        server.oauthStatus !== "connected" &&
        (state === "needs_sign_in" || state === "not_working" || state === "not_connected"),
      manageable,
      organization: Boolean(server.organization),
      allBots: server.allBots !== false,
      botIds: active
        .filter((bot) => assignments.some((row) => row.botId === bot.id && row.serverId === id))
        .map((bot) => bot.id),
      bots: choices,
    };
  },

  addMcpServer: async ([spaceId, draft], store) => {
    let id = "";
    const result = await reply(async () => {
      const config = configOf(draft, null);
      const scope = { space: spaceId };
      const created =
        draft.access === "organization"
          ? await rpc(store, "mcp/servers/createForOrganization", config, scope)
          : draft.access === "chosen"
            ? await rpc(store, "mcp/servers/createForBots", { config, botIds: draft.botIds }, scope)
            : await rpc(store, "mcp/servers/create", config, scope);
      id = created.id;
    });
    return { ...result, id, url: "" };
  },

  // Settings and who can use the server go in one save, so neither is kept without the other.
  saveMcpServer: ([spaceId, id, draft], store) =>
    reply(async () => {
      const scope = { space: spaceId };
      const server = await serverOf(store, spaceId, id);
      const assignments = await rpc(store, "mcp/assignments/all", undefined, scope);
      const saved: McpServerAccess = {
        allBots: server.allBots !== false,
        botIds: assignments.filter((row) => row.serverId === id).map((row) => row.botId),
      };
      const access = accessOf(draft);
      const accessChanged = !server.organization && !sameMcpServerAccess(access, saved);
      const config = settingsChanged(draft, server) ? configOf(draft, server) : null;
      if (config && accessChanged)
        await rpc(store, "mcp/servers/save", { id, config, access }, scope);
      else if (config) await rpc(store, "mcp/servers/update", { id, config }, scope);
      else if (accessChanged) await rpc(store, "mcp/servers/agents", { id, ...access }, scope);
    }),

  testMcpServer: ([spaceId, id], store) =>
    reply(async () => {
      await rpc(store, "mcp/servers/test", { id }, { space: spaceId });
    }),

  removeMcpServer: ([spaceId, id], store) =>
    reply(async () => {
      await rpc(store, "mcp/servers/remove", { id }, { space: spaceId });
    }),

  signInMcpServer: async ([spaceId, id], store) => {
    let url = "";
    const result = await reply(async () => {
      url = signInUrl(await rpc(store, "mcp/oauth/begin", { serverId: id }, { space: spaceId }));
    });
    return { ...result, id, url };
  },

  signOutMcpServer: ([spaceId, id], store) =>
    reply(async () => {
      await rpc(store, "mcp/oauth/disconnect", { serverId: id }, { space: spaceId });
    }),

  // Whether a sign-in opened in the browser has finished: "connected", "pending", or "stopped"
  // when the server was removed meanwhile.
  checkMcpServer: async ([spaceId, id], store) => {
    let status = "stopped";
    const result = await reply(async () => {
      const servers = await rpc(store, "mcp/servers/list", undefined, { space: spaceId });
      const server = servers.find((entry) => entry.id === id);
      if (server) status = server.oauthStatus === "connected" ? "connected" : "pending";
    });
    return { ...result, connectionId: id, status };
  },

  // A server from a catalog search that signs the person in: added, or the one already added
  // reused, with its sign-in started.
  connectFoundServer: async ([spaceId, name, endpoint], store) => {
    let id = "";
    let url = "";
    const result = await reply(async () => {
      const connected = await rpc(
        store,
        "mcp/servers/connect",
        { name, endpoint },
        { space: spaceId },
      );
      id = connected.server.id;
      if (connected.signIn.status !== "already_connected") url = signInUrl(connected.signIn);
    });
    return { ...result, id, url };
  },
};
