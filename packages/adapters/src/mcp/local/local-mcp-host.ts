import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { isRecord, redactSecrets } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";
import { closeMcpResource } from "../mcp-close.js";
import type { LocalMcpHostSystem, LocalMcpLaunch } from "./local-mcp-config.js";
import {
  findLocalMcpConfigs,
  isCredentialVariable,
  launchReviewLines,
  localMcpLaunchDigest,
  localMcpServerName,
  readLocalMcpConfig,
  resolveLocalMcpLaunch,
  visibleLaunchText,
} from "./local-mcp-config.js";
import type {
  LocalMcpCallResult,
  LocalMcpImport,
  LocalMcpOperation,
  LocalMcpScope,
  LocalMcpTool,
} from "./local-mcp-protocol.js";
import {
  LOCAL_MCP_MAX_RESULT_BYTES,
  LOCAL_MCP_MAX_SERVERS,
  LOCAL_MCP_MAX_TOOL_LIST_BYTES,
  LOCAL_MCP_MAX_TOOLS,
  LocalMcpError,
  localMcpCallResult,
  localMcpTool,
} from "./local-mcp-protocol.js";
import type { LocalMcpApproval, LocalMcpStorage } from "./local-mcp-store.js";
import { createLocalMcpStore } from "./local-mcp-store.js";

export { localMcpSearchPath } from "./local-mcp-config.js";

const START_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 5 * 60_000;
const IDLE_MS = 30 * 60_000;
const MAX_SESSIONS = 16;
/** Calls the model made together arrive together, so each learns of a lost session. */
const LOST_GRACE_MS = 1_000;
const MAX_TOOL_PAGES = 20;
const MAX_DESCRIPTION_CHARS = 20_000;
/** Shorter values, such as "1" or "true", would blank out ordinary text. */
const MIN_SECRET_CHARS = 6;

const SESSION_LOST =
  "This server's session ended, so ids and handles from earlier calls no longer work. Nothing was run. Call again to start a new session, then look up what you need again.";
const SESSION_STOPPED =
  "The server stopped before it answered, so ids and handles from earlier calls no longer work. Check whether the action happened before trying again.";
const NOT_APPROVED =
  "This server is not approved on the user's computer. Use import_local_mcp so they can approve it.";
const CONFIG_CHANGED =
  "This server's config changed since the user approved it, so nothing was run. Use import_local_mcp so they can review and approve it again.";

export interface LocalMcpReview {
  name: string;
  /** Text safe to show as is: quoted, with invisible characters written out. */
  config: string;
  launch: string[];
  /** Another server follows, so this one can be skipped. */
  more: boolean;
}

/** The desktop's own dialogs. Only a person's click in one of them answers. */
export interface LocalMcpPrompts {
  chooseConfig(signal: AbortSignal): Promise<{ path: string; folder: boolean } | null>;
  approve(review: LocalMcpReview, signal: AbortSignal): Promise<"allow" | "skip" | "stop">;
}

interface Session {
  serverId: string;
  ready: Promise<Client>;
  close(): Promise<void>;
  active: number;
  lastUsed: number;
  idle?: NodeJS.Timeout;
}

const toolPage = z.object({ tools: z.array(z.unknown()), nextCursor: z.string().optional() });

/**
 * The tool servers one paired account approved on this computer. It reads each launch from the
 * local config, runs it only while it matches what was approved, and keeps one process per chat so
 * handles a server gives out stay valid between calls. Requests name servers by id and never carry
 * a path, command or variable.
 */
export function createLocalMcpHost(options: {
  /** The account and pairing every session belongs to. */
  identity: { userId: string; deviceId: string };
  storage: LocalMcpStorage;
  prompts: LocalMcpPrompts;
  system: LocalMcpHostSystem;
  /** The approved servers changed, so whoever lists them reads again. */
  onChange?: () => void;
  idleMs?: number;
  callTimeoutMs?: number;
  lostGraceMs?: number;
}) {
  const { identity, prompts, system } = options;
  const store = createLocalMcpStore(options.storage);
  const sessions = new Map<string, Session>();
  const opening = new Map<string, Promise<Session>>();
  const reportedLost = new Map<string, number>();
  let lifetime = new AbortController();
  let closed = false;
  let importing = false;
  let declinedRun: string | undefined;

  const owned = async (spaceId?: string) =>
    (await store.approvals()).filter(
      (item) =>
        item.userId === identity.userId && (spaceId === undefined || item.spaceId === spaceId),
    );

  function sessionKey(scope: LocalMcpScope, serverId: string) {
    const parts = [
      identity.userId,
      identity.deviceId,
      scope.spaceId,
      scope.threadId,
      scope.botId,
      serverId,
    ];
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  }

  function endSession(key: string, session: Session): Promise<void> {
    if (sessions.get(key) === session) sessions.delete(key);
    clearTimeout(session.idle);
    return closeMcpResource(() => session.close());
  }

  async function endSessions(serverId?: string): Promise<void> {
    if (serverId === undefined) {
      lifetime.abort(new LocalMcpError("Local tool servers were stopped on this computer."));
      lifetime = new AbortController();
    }
    await Promise.all(
      [...sessions]
        .filter(([, session]) => serverId === undefined || session.serverId === serverId)
        .map(([key, session]) => endSession(key, session)),
    );
  }

  function start(key: string, serverId: string, launch: LocalMcpLaunch): Session {
    const transport = new StdioClientTransport({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      // The SDK adds only its short list of login variables, never this app's environment.
      env: { PATH: system.searchPath.join(path.delimiter), ...launch.env },
      stderr: "ignore",
      maxBufferSize: 2 * LOCAL_MCP_MAX_RESULT_BYTES,
    });
    // No capabilities: the server cannot ask for files, model calls or answers from the person.
    const client = new Client({ name: "rakazo", version: "0.1.0" }, { capabilities: {} });
    const session: Session = {
      serverId,
      ready: client.connect(transport, { timeout: START_TIMEOUT_MS }).then(() => client),
      close: () => client.close(),
      active: 0,
      lastUsed: Date.now(),
    };
    client.onclose = () => {
      clearTimeout(session.idle);
      if (sessions.get(key) === session) sessions.delete(key);
    };
    let listing = false;
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (listing) return;
      listing = true;
      await bestEffort("refresh local tools", refreshTools(serverId, client, launch));
      listing = false;
    });
    sessions.set(key, session);
    session.ready.catch(() => void endSession(key, session));
    return session;
  }

  /** The next call may start over once this one has told the bot its handles are gone. */
  async function reportLost(key: string) {
    reportedLost.set(key, Date.now());
    await store.clearStarted(key);
  }

  function rest(key: string, session: Session) {
    session.lastUsed = Date.now();
    clearTimeout(session.idle);
    if (session.active || sessions.get(key) !== session) return;
    session.idle = setTimeout(() => void endSession(key, session), options.idleMs ?? IDLE_MS);
    session.idle.unref();
  }

  async function makeRoom() {
    if (sessions.size < MAX_SESSIONS) return;
    const [oldest] = [...sessions]
      .filter(([, session]) => !session.active)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    if (!oldest)
      throw new LocalMcpError("Too many local tool servers are busy. Try again shortly.");
    await endSession(...oldest);
  }

  async function listTools(
    client: Client,
    launch: LocalMcpLaunch,
    signal?: AbortSignal,
  ): Promise<LocalMcpTool[]> {
    const tools: LocalMcpTool[] = [];
    let bytes = 0;
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const listed = await client.request(
        { method: "tools/list", params: cursor ? { cursor } : {} },
        toolPage,
        { signal, timeout: START_TIMEOUT_MS },
      );
      for (const item of listed.tools) {
        const tool = localMcpTool.safeParse(withoutSecrets(item, launchSecrets(launch))).data;
        // A name that held a credential could not be called once it is hidden.
        if (!tool || !isRecord(item) || tool.name !== item.name) continue;
        tool.description = tool.description?.slice(0, MAX_DESCRIPTION_CHARS);
        bytes += Buffer.byteLength(JSON.stringify(tool));
        if (tools.length >= LOCAL_MCP_MAX_TOOLS || bytes > LOCAL_MCP_MAX_TOOL_LIST_BYTES)
          return tools;
        tools.push(tool);
      }
      cursor = listed.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  async function refreshTools(serverId: string, client: Client, launch: LocalMcpLaunch) {
    const tools = await listTools(client, launch);
    const saved = (await store.approvals()).find(({ id }) => id === serverId);
    if (saved && JSON.stringify(saved.tools) !== JSON.stringify(tools))
      await store.setTools(serverId, tools);
  }

  /** The launch read from the config now, or undefined when it is not the one approved. */
  async function approvedLaunch(approval: LocalMcpApproval): Promise<LocalMcpLaunch | undefined> {
    try {
      const entry = (await readLocalMcpConfig(approval.configPath)).get(approval.entry);
      const launch = await resolveLocalMcpLaunch(approval.configPath, entry, system);
      return localMcpLaunchDigest(launch, approval.salt) === approval.digest ? launch : undefined;
    } catch {
      return undefined;
    }
  }

  /** Calls that arrive together share one start, or all hear that the earlier session is gone. */
  function openSession(key: string, serverId: string, launch: LocalMcpLaunch): Promise<Session> {
    const pending = opening.get(key);
    if (pending) return pending;
    const { signal } = lifetime;
    const open = async () => {
      const lost =
        Date.now() - (reportedLost.get(key) ?? 0) < (options.lostGraceMs ?? LOST_GRACE_MS);
      if (lost) throw new LocalMcpError(SESSION_LOST);
      if (await store.wasStarted(key)) {
        await reportLost(key);
        throw new LocalMcpError(SESSION_LOST);
      }
      reportedLost.delete(key);
      await makeRoom();
      await store.markStarted(key);
      signal.throwIfAborted();
      // Removed while this waited: its sessions were already ended, so none may start now.
      if (!store.isApproved(serverId)) throw new LocalMcpError(NOT_APPROVED);
      const session = start(key, serverId, launch);
      // The call that wanted it may already be cancelled, and then nothing else would stop it.
      rest(key, session);
      void bestEffort(
        "refresh local tools",
        session.ready.then((client) => refreshTools(serverId, client, launch)),
      );
      return session;
    };
    const opened = open().finally(() => opening.delete(key));
    opening.set(key, opened);
    return opened;
  }

  async function call(
    scope: LocalMcpScope,
    operation: Extract<LocalMcpOperation, { kind: "call" }>,
    signal: AbortSignal,
  ): Promise<LocalMcpCallResult> {
    const { serverId } = operation;
    const approval = (await owned(scope.spaceId)).find(({ id }) => id === serverId);
    if (!approval) throw new LocalMcpError(NOT_APPROVED);
    const launch = await approvedLaunch(approval);
    if (!launch) {
      await endSessions(serverId);
      throw new LocalMcpError(CONFIG_CHANGED);
    }
    signal.throwIfAborted();
    const key = sessionKey(scope, serverId);
    const session = sessions.get(key) ?? (await openSession(key, serverId, launch));
    signal.throwIfAborted();
    clearTimeout(session.idle);
    session.active += 1;
    try {
      let client: Client;
      try {
        client = await session.ready;
      } catch {
        signal.throwIfAborted();
        // It never answered, so it gave out nothing a new session could confuse.
        await store.clearStarted(key);
        throw new LocalMcpError("The server did not start on the user's computer.");
      }
      // Approval can be withdrawn while the server starts.
      if (!(await owned(scope.spaceId)).some(({ id }) => id === serverId)) {
        await endSession(key, session);
        throw new LocalMcpError(NOT_APPROVED);
      }
      const result = await client.request(
        { method: "tools/call", params: { name: operation.tool, arguments: operation.args } },
        localMcpCallResult,
        { signal, timeout: options.callTimeoutMs ?? CALL_TIMEOUT_MS },
      );
      if (Buffer.byteLength(JSON.stringify(result)) > LOCAL_MCP_MAX_RESULT_BYTES)
        throw new LocalMcpError("The server's answer is too large. Ask for less at a time.");
      return withoutSecrets(result, launchSecrets(launch)) as LocalMcpCallResult;
    } catch (error) {
      if (error instanceof LocalMcpError || signal.aborted) throw error;
      if (sessions.get(key) !== session) {
        await reportLost(key);
        throw new LocalMcpError(SESSION_STOPPED);
      }
      throw new LocalMcpError(callFailure(error, launchSecrets(launch)));
    } finally {
      session.active -= 1;
      rest(key, session);
    }
  }

  async function runImport(scope: LocalMcpScope, signal: AbortSignal): Promise<LocalMcpImport> {
    const result: LocalMcpImport = { status: "cancelled", connected: [], notConnected: [] };
    const chosen = await prompts.chooseConfig(signal);
    signal.throwIfAborted();
    if (!chosen) return result;
    const files = chosen.folder ? await findLocalMcpConfigs(chosen.path) : [chosen.path];
    const entries: Array<{ configPath: string; key: string; entry: unknown }> = [];
    for (const configPath of files) {
      try {
        for (const [key, entry] of await readLocalMcpConfig(configPath))
          entries.push({ configPath, key, entry });
      } catch (error) {
        result.notConnected.push({
          name: "Config",
          reason: error instanceof LocalMcpError ? error.message : "The config could not be read.",
        });
      }
    }
    let stopped = false;
    let declined = false;
    const offered = entries.slice(0, LOCAL_MCP_MAX_SERVERS);
    for (const [index, { configPath, key, entry }] of offered.entries()) {
      if (stopped) break;
      const name = localMcpServerName(key);
      const refuse = (reason: string) => result.notConnected.push({ name, reason });
      let launch: LocalMcpLaunch;
      try {
        launch = await resolveLocalMcpLaunch(configPath, entry, system);
      } catch (error) {
        refuse(error instanceof LocalMcpError ? error.message : "Its launch could not be read.");
        continue;
      }
      const earlier = (await owned(scope.spaceId)).filter(
        (item) => item.configPath === configPath && item.entry === key,
      );
      if (earlier.some((item) => localMcpLaunchDigest(launch, item.salt) === item.digest)) {
        result.connected.push(name);
        continue;
      }
      if ((await owned()).length - earlier.length >= LOCAL_MCP_MAX_SERVERS) {
        refuse("Too many servers are approved on this computer. Remove one in Settings first.");
        continue;
      }
      const answer = await prompts.approve(
        {
          name,
          config: visibleLaunchText(configPath),
          launch: launchReviewLines(launch),
          more: index < offered.length - 1,
        },
        signal,
      );
      signal.throwIfAborted();
      stopped = answer === "stop";
      if (answer !== "allow") {
        declined = true;
        refuse("The user did not approve it.");
        continue;
      }
      const salt = randomBytes(16).toString("hex");
      const approval: LocalMcpApproval = {
        id: randomBytes(8).toString("hex"),
        name,
        tools: [],
        userId: identity.userId,
        spaceId: scope.spaceId,
        configPath,
        entry: key,
        salt,
        digest: localMcpLaunchDigest(launch, salt),
      };
      await makeRoom();
      const session = start(sessionKey(scope, approval.id), approval.id, launch);
      const endOnAbort = () => void endSession(sessionKey(scope, approval.id), session);
      signal.addEventListener("abort", endOnAbort, { once: true });
      try {
        approval.tools = await listTools(await session.ready, launch, signal);
        signal.throwIfAborted();
        await store.markStarted(sessionKey(scope, approval.id));
        await store.save(approval, new Set(earlier.map(({ id }) => id)));
      } catch {
        await endSession(sessionKey(scope, approval.id), session);
        signal.throwIfAborted();
        refuse("It started but did not answer as an MCP server.");
        continue;
      } finally {
        signal.removeEventListener("abort", endOnAbort);
      }
      await Promise.all(earlier.map(({ id }) => endSessions(id)));
      rest(sessionKey(scope, approval.id), session);
      options.onChange?.();
      result.connected.push(name);
    }
    result.status = result.connected.length
      ? "connected"
      : declined
        ? "cancelled"
        : "nothing_to_import";
    result.notConnected = result.notConnected.slice(0, LOCAL_MCP_MAX_SERVERS);
    return result;
  }

  return {
    async handle(
      scope: LocalMcpScope,
      operation: LocalMcpOperation,
      request: { runId?: string; signal: AbortSignal },
    ): Promise<unknown> {
      if (closed) throw new LocalMcpError("Local tool servers are stopped on this computer.");
      const signal = AbortSignal.any([request.signal, lifetime.signal]);
      if (operation.kind === "call") return call(scope, operation, signal);
      if (operation.kind === "list")
        return {
          servers: (await owned(scope.spaceId)).map(({ id, name, tools }) => ({ id, name, tools })),
        };
      if (importing) throw new LocalMcpError("An import is already open on the user's computer.");
      if (request.runId && request.runId === declinedRun)
        throw new LocalMcpError(
          "The user already closed the import. Ask them before trying again.",
        );
      importing = true;
      try {
        const result = await runImport(scope, signal);
        if (result.status === "cancelled") declinedRun = request.runId;
        return result;
      } finally {
        importing = false;
      }
    },
    async servers() {
      return (await owned()).map(({ id, name }) => ({ id, name }));
    },
    async remove(id: string) {
      if (!(await owned()).some((item) => item.id === id)) return;
      await store.remove(id);
      options.onChange?.();
      await endSessions(id);
    },
    /** Stops every server but keeps approvals, as when the connection or consent goes away. */
    endSessions: () => endSessions(),
    close() {
      closed = true;
      return endSessions();
    },
  };
}

export type LocalMcpHost = ReturnType<typeof createLocalMcpHost>;

const launchSecrets = (launch: LocalMcpLaunch) =>
  Object.entries(launch.env).flatMap(([name, value]) =>
    value.length >= MIN_SECRET_CHARS && isCredentialVariable(name, value) ? [value] : [],
  );

function callFailure(error: unknown, secrets: string[]): string {
  // A JSON-RPC error is the server's own answer, like a tool result.
  const message = error instanceof Error ? error.message : "The call failed.";
  return redactSecrets(message, secrets).slice(0, 2_000);
}

function withoutSecrets(value: unknown, secrets: string[]): unknown {
  if (!secrets.length) return value;
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => withoutSecrets(item, secrets));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, withoutSecrets(item, secrets)]),
  );
}
