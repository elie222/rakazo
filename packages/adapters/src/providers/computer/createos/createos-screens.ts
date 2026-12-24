import type {
  AdapterContext,
  ComputerRef,
  ScreenRequest,
  ScreenSession,
} from "@rakazo/adapter-kit";
import { boundedSandboxCommandTimeoutMs } from "@rakazo/core/node/sandbox-command";
import { screenSessionKey } from "../../../computers/screens/computer-screens.js";
import type { CreateOSClient } from "./createos-client.js";
import {
  CREATEOS_WORKSPACE,
  ignoreMissingCreateOSResource,
  isAllowedCreateOSScreenUrl,
  isMissingCreateOSResource,
} from "./createos-client.js";

const CREATEOS_DRAINING_SCREEN = "draining:";
const CREATEOS_SCREEN_MAP_PATH = `${CREATEOS_WORKSPACE}/.rakazo/screens.json`;
export const CREATEOS_SCREEN_MAP_SENTINEL = "RAKAZO_SCREEN_MAP_V1";
const CREATEOS_SCREEN_MAP_NEED_CREATE = "NEED_CREATE";
/**
 * Shared by the API and worker. Screen ids are claimed under a file lock so two
 * processes cannot assign the same session to different displays.
 */
export const CREATEOS_SCREEN_MAP_SCRIPT = `
import fcntl, json, os, sys

def write_map(path, data):
    temporary = path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(data, handle)
    os.replace(temporary, path)

op, key, screen_id, path = sys.argv[2:6]
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path + ".lock", "a", encoding="utf-8") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    try:
        with open(path, encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}
    data = {
        item_key: item_value
        for item_key, item_value in data.items()
        if isinstance(item_key, str) and isinstance(item_value, str) and item_value
    }
    if op == "remove":
        current = data.get(key) or ""
        if screen_id and current != screen_id:
            print("mismatch")
        else:
            data.pop(key, None)
            write_map(path, data)
            print("ok")
    elif op == "begin-release":
        current = data.get(key) or ""
        if current.startswith("draining:"):
            print(current[len("draining:"):])
        elif current:
            data[key] = "draining:" + current
            write_map(path, data)
            print(current)
        else:
            print("")
    elif op == "abort-release":
        current = data.get(key) or ""
        if screen_id and current == "draining:" + screen_id:
            data[key] = screen_id
            write_map(path, data)
        print("ok")
    elif op == "commit-release":
        current = data.get(key) or ""
        if screen_id and current == "draining:" + screen_id:
            data.pop(key, None)
            write_map(path, data)
        print("ok")
    elif op == "put":
        current = data.get(key) or ""
        if current and not current.startswith("draining:"):
            print(current)
        elif screen_id == "screen-0" and "screen-0" in data.values():
            print("NEED_CREATE")
        else:
            data[key] = screen_id
            write_map(path, data)
            print(screen_id)
    else:
        print(json.dumps(data))
`;

interface CreateOSScreenConnection {
  screen_id: string;
  url?: string;
  path?: string;
  token?: string;
}

export class CreateOSScreens {
  private readonly screenAssignments = new Map<string, Map<string, string>>();
  /** Serializes assignment changes with the connect decision for one session. */
  private readonly screenGates = new Map<string, Promise<void>>();
  /** Sessions whose remote screen is being torn down. Checked before a URL is returned. */
  private readonly retiringSessions = new Set<string>();
  /** Connect calls that already resolved a screen id and have not finished yet. */
  private readonly activeScreenConnections = new Map<string, Set<Promise<void>>>();

  constructor(private readonly client: CreateOSClient) {}

  async releaseScreen(computer: ComputerRef, context: AdapterContext): Promise<void> {
    // Releasing a screen must not resume a stopped sandbox. Its assignment stays for reuse.
    if ((await this.client.getSandbox(computer.providerRef, context)).status !== "running") return;
    const screenKey = screenSessionKey(context);
    const gateKey = this.screenGateKey(computer.providerRef, screenKey);
    const screenId = await this.withScreenGate(gateKey, async () => {
      // Visible before the map update returns, so a connect does not hand back this screen.
      this.retiringSessions.add(gateKey);
      try {
        return await this.runScreenMap(computer, "begin-release", screenKey, "", context);
      } catch (error) {
        this.retiringSessions.delete(gateKey);
        throw error;
      }
    });
    this.screenAssignments.get(computer.providerRef)?.delete(screenKey);
    if (!screenId) {
      this.retiringSessions.delete(gateKey);
      return;
    }
    try {
      // The assignment is draining, so a new connect will not adopt this id.
      // Wait until connects that already resolved it finish or rebind, then delete.
      if (screenId !== "screen-0") {
        await this.waitForScreenConnections(computer.providerRef, screenId);
        await this.deleteScreen(computer, screenId, context);
      }
    } catch (error) {
      await this.runScreenMap(computer, "abort-release", screenKey, screenId, context);
      throw error;
    } finally {
      this.retiringSessions.delete(gateKey);
    }
    await this.runScreenMap(computer, "commit-release", screenKey, screenId, context);
  }

  forget(id: string): void {
    this.screenAssignments.delete(id);
  }

  /**
   * Bind a session to its current screen. A release marks that assignment draining
   * before the remote screen disappears; this either returns a live connection or
   * allocates a replacement instead of a null URL.
   */
  async connectScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
  ): Promise<ScreenSession> {
    return this.connectAssignedScreen(computer, request, context, 0);
  }

  private async connectAssignedScreen(
    computer: ComputerRef,
    request: ScreenRequest,
    context: AdapterContext,
    attempt: number,
  ): Promise<ScreenSession> {
    const screenKey = screenSessionKey(context);
    const gateKey = this.screenGateKey(computer.providerRef, screenKey);
    const screenId = await this.resolveScreen(computer, context);
    const endConnection = this.trackScreenConnection(computer.providerRef, screenId);
    let outcome: "keep" | "retry" | "empty" = "empty";
    let session: ScreenSession | undefined;
    try {
      let missed = false;
      const connection = await this.client
        .getJson<CreateOSScreenConnection>(
          `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/screens/${encodeURIComponent(screenId)}/connect`,
          context,
        )
        .catch((error) => {
          if (!isMissingCreateOSResource(error)) throw error;
          missed = true;
          return null;
        });
      const rawUrl = connection?.url ?? connection?.path;
      if (!missed && !rawUrl) {
        outcome = "empty";
      } else {
        outcome = await this.withScreenGate(gateKey, async () => {
          const recorded = await this.readScreenMap(computer, context);
          const current = liveScreenId(recorded[screenKey]);
          if (this.retiringSessions.has(gateKey) || missed || current !== screenId) {
            if (missed && recorded[screenKey] === screenId) {
              await this.runScreenMap(computer, "remove", screenKey, screenId, context);
              this.screenAssignments.get(computer.providerRef)?.delete(screenKey);
            }
            return attempt < 1 ? "retry" : "empty";
          }
          return "keep";
        });
        if (outcome === "keep" && connection && rawUrl) {
          // A release queued on this gate marks the session before its map update returns.
          await Promise.resolve();
          const current = liveScreenId((await this.readScreenMap(computer, context))[screenKey]);
          if (this.retiringSessions.has(gateKey) || current !== screenId) {
            outcome = attempt < 1 ? "retry" : "empty";
          } else {
            session = this.screenSession(rawUrl, connection.token, request);
          }
        }
      }
    } finally {
      endConnection();
    }
    if (outcome === "keep" && session) return session;
    if (outcome === "retry") {
      try {
        return await this.connectAssignedScreen(computer, request, context, attempt + 1);
      } catch (error) {
        if (isMissingCreateOSResource(error)) return emptyScreenSession();
        throw error;
      }
    }
    return emptyScreenSession();
  }

  private screenSession(
    rawUrl: string,
    token: string | undefined,
    request: ScreenRequest,
  ): ScreenSession {
    const url = new URL(rawUrl, this.client.baseUrl);
    if (!isAllowedCreateOSScreenUrl(url, this.client.baseUrl)) {
      throw new Error("CreateOS screen URL host is not allowed");
    }
    url.searchParams.set("autoconnect", "true");
    url.searchParams.set("resize", "scale");
    if (token && !url.searchParams.has("token")) url.searchParams.set("token", token);
    if (!request.interactive) url.searchParams.set("view_only", "true");
    return { url: url.toString(), mimeType: "text/html", close: async () => undefined };
  }

  private screenGateKey(providerRef: string, screenKey: string): string {
    return `${providerRef}\0${screenKey}`;
  }

  private async withScreenGate<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.screenGates.get(key) ?? Promise.resolve();
    let releaseCurrent!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const tail = previous.then(() => current);
    this.screenGates.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      releaseCurrent();
      if (this.screenGates.get(key) === tail) this.screenGates.delete(key);
    }
  }

  private trackScreenConnection(providerRef: string, screenId: string): () => void {
    const key = `${providerRef}\0${screenId}`;
    let connections = this.activeScreenConnections.get(key);
    if (!connections) {
      connections = new Set();
      this.activeScreenConnections.set(key, connections);
    }
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const active = connections;
    active.add(pending);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      finish();
      active.delete(pending);
      if (active.size === 0 && this.activeScreenConnections.get(key) === active) {
        this.activeScreenConnections.delete(key);
      }
    };
  }

  private async waitForScreenConnections(providerRef: string, screenId: string): Promise<void> {
    const key = `${providerRef}\0${screenId}`;
    for (;;) {
      const pending = [...(this.activeScreenConnections.get(key) ?? [])];
      if (pending.length === 0) return;
      await Promise.all(pending);
    }
  }

  async resolveScreen(computer: ComputerRef, context: AdapterContext): Promise<string> {
    const screenKey = screenSessionKey(context);
    // Another process can release and reassign this session. The shared map is
    // the assignment; the process-local cache is only a copy of the last read.
    const recorded = await this.readScreenMap(computer, context);
    const existing = liveScreenId(recorded[screenKey]);
    if (existing) {
      this.rememberScreen(computer.providerRef, screenKey, existing);
      return existing;
    }
    const screenId = Object.values(recorded).includes("screen-0")
      ? await this.createScreen(computer, context)
      : "screen-0";
    const stored = await this.claimScreen(computer, screenKey, screenId, context);
    this.rememberScreen(computer.providerRef, screenKey, stored);
    return stored;
  }

  private rememberScreen(providerRef: string, screenKey: string, screenId: string): void {
    let assignments = this.screenAssignments.get(providerRef);
    if (!assignments) {
      assignments = new Map();
      this.screenAssignments.set(providerRef, assignments);
    }
    assignments.set(screenKey, screenId);
  }

  private async claimScreen(
    computer: ComputerRef,
    screenKey: string,
    screenId: string,
    context: AdapterContext,
  ): Promise<string> {
    let stored = await this.runScreenMap(computer, "put", screenKey, screenId, context);
    if (stored !== CREATEOS_SCREEN_MAP_NEED_CREATE) return stored;
    const created = await this.createScreen(computer, context);
    stored = await this.runScreenMap(computer, "put", screenKey, created, context);
    if (stored !== created) await this.deleteScreen(computer, created, context);
    if (stored === CREATEOS_SCREEN_MAP_NEED_CREATE) {
      throw new Error("CreateOS screen assignment failed");
    }
    return stored;
  }

  private async createScreen(computer: ComputerRef, context: AdapterContext): Promise<string> {
    const created = await this.client.postJson<{ screen_id?: string }>(
      `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/screens`,
      { width: 1280, height: 800 },
      context,
    );
    if (!created?.screen_id) throw new Error("CreateOS did not return a screen id");
    return created.screen_id;
  }

  private async deleteScreen(
    computer: ComputerRef,
    screenId: string,
    context: AdapterContext,
  ): Promise<void> {
    if (screenId === "screen-0") return;
    await this.client
      .request(
        "DELETE",
        `/v1/sandboxes/${encodeURIComponent(computer.providerRef)}/computer/screens/${encodeURIComponent(screenId)}`,
        context,
      )
      .catch(ignoreMissingCreateOSResource);
  }

  private async readScreenMap(
    computer: ComputerRef,
    context: AdapterContext,
  ): Promise<Record<string, string>> {
    const stdout = await this.runScreenMap(computer, "read", "", "", context);
    if (!stdout) return {};
    const parsed = JSON.parse(stdout) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const entries: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value) entries[key] = value;
    }
    return entries;
  }

  private async runScreenMap(
    computer: ComputerRef,
    op: "read" | "put" | "remove" | "begin-release" | "abort-release" | "commit-release",
    key: string,
    screenId: string,
    context: AdapterContext,
  ): Promise<string> {
    const result = await this.client.runCommand(
      computer,
      {
        argv: [
          "python3",
          "-I",
          "-c",
          CREATEOS_SCREEN_MAP_SCRIPT,
          CREATEOS_SCREEN_MAP_SENTINEL,
          op,
          key,
          screenId,
          CREATEOS_SCREEN_MAP_PATH,
        ],
      },
      context,
      boundedSandboxCommandTimeoutMs(undefined),
    );
    if ((result.result?.exit_code ?? 1) !== 0) {
      throw new Error(
        result.result?.stderr || result.result?.error || "CreateOS screen map failed",
      );
    }
    return (result.result?.stdout ?? "").trim();
  }
}

function emptyScreenSession(): ScreenSession {
  return { url: null, mimeType: "text/html", close: async () => undefined };
}

function liveScreenId(value: string | undefined): string | undefined {
  if (!value || value.startsWith(CREATEOS_DRAINING_SCREEN)) return undefined;
  return value;
}
