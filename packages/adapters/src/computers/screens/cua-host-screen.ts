import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { looksLikeCredential } from "@rakazo/core/credentials";
import { pollUntil } from "@rakazo/core/retry";
import { bestEffort } from "@rakazo/logging";
import type {
  HostScreen,
  HostScreenAction,
  HostScreenObservation,
  HostScreenScope,
} from "./host-screen.js";
import {
  actThenObserve,
  boundedHostScreenTree,
  checkLiveWindow,
  checkScreenSnapshot,
  EXPIRED_LIVE_GRANT_MESSAGE,
  HOST_SCREEN_MAX_ELEMENTS,
  HOST_SCREEN_MAX_IMAGE_DIMENSION,
  HostScreenError,
  SENSITIVE_WINDOW_MESSAGE,
  screenSnapshot,
} from "./host-screen.js";
import type { MacTarget } from "./mac-control.js";
import { macControl } from "./mac-control.js";

/** What the driver returns for one tool call: MCP content blocks and structured output. */
export interface CuaToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredContent?: Record<string, unknown>;
}

export interface CuaToolClient {
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CuaToolResult>;
  close(): Promise<void>;
}

export interface CuaHostScreenOptions {
  control?: Parameters<typeof macControl>[0];
  watch?: (
    pid: number,
    windowId: number,
    signal: AbortSignal,
  ) => AsyncIterable<{ jpeg: string; text: string; recognized: string }>;
  /** Starts a driver process. Called again after the previous one exits or idles out. */
  connect: () => Promise<CuaToolClient>;
  /** Resolves once the OS lets this app read and drive other apps; throws a HostScreenError otherwise. */
  permissions: () => Promise<void>;
  /** This app's own process. Driving it could answer its own approval cards. */
  selfPid: number;
  idleMs?: number;
}

interface CuaApp {
  name: string;
  bundle_id?: string;
  pid: number;
  running: boolean;
  active?: boolean;
}

interface CuaWindow {
  window_id: number;
  pid: number;
  title?: string;
  layer?: number;
  is_on_screen?: boolean;
  z_index?: number | null;
  bounds?: { width?: number; height?: number };
}

/** Strips under this height or width, such as Safari's toolbar, are never the main window. */
const MIN_WINDOW_SIDE = 100;
/** Untitled windows under this share of the app's largest visible window are popups. */
const MIN_WINDOW_AREA_SHARE = 0.25;

function windowSize(window: CuaWindow): { width: number; height: number } | undefined {
  const width = window.bounds?.width;
  const height = window.bounds?.height;
  if (
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

function windowArea(window: CuaWindow) {
  const size = windowSize(window);
  return size ? size.width * size.height : 0;
}

function isAuxiliaryWindow(window: CuaWindow, largestArea: number) {
  const size = windowSize(window);
  if (!size) return false;
  if (Math.min(size.width, size.height) < MIN_WINDOW_SIDE) return true;
  // A titled window is a document or dialog the user brought forward, whatever its size.
  if (window.title?.trim()) return false;
  return size.width * size.height < largestArea * MIN_WINDOW_AREA_SHARE;
}

type Target = MacTarget;

const LAUNCH_WAIT_MS = 4_000;

/** Starts the driver as this app's child, so the OS credits its permissions to this app. */
export function cuaDriverConnector(options: {
  command: string;
  /** The driver's own state and config, kept apart from any standalone install. */
  home: string;
}): () => Promise<CuaToolClient> {
  return async () => {
    const transport = new StdioClientTransport({
      command: options.command,
      args: ["mcp", "--direct"],
      env: {
        ...getDefaultEnvironment(),
        CUA_DRIVER_RS_HOME: options.home,
        CUA_DRIVER_RS_TELEMETRY_ENABLED: "0",
        CUA_TELEMETRY_ENABLED: "0",
        CUA_DRIVER_RS_UPDATE_CHECK: "0",
        CUA_DRIVER_DISABLE_RUN_SCRIPT: "1",
        CUA_DRIVER_DISABLE_UNRESTRICTED: "1",
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "rakazo", version: "1" });
    await client.connect(transport);
    return {
      async call(name, args, signal) {
        return (await client.callTool({ name, arguments: args }, undefined, {
          signal,
          timeout: 60_000,
        })) as CuaToolResult;
      },
      close: () => client.close(),
    };
  };
}

export function createCuaHostScreen(options: CuaHostScreenOptions): HostScreen {
  const control = options.control && macControl(options.control);
  let client: Promise<CuaToolClient> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let active = 0;
  const watched = new Map<number, { app: string; pid: number }>();
  // The latest snapshot per window: element numbers in actions refer to it.
  const snapshots = new Map<number, string>();

  function release() {
    const current = client;
    client = undefined;
    control?.close();
    snapshots.clear();
    watched.clear();
    void current?.then((c) => c.close()).catch(() => undefined);
  }

  async function call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    clearTimeout(idle);
    active += 1;
    try {
      if (!client) {
        // Stored before the first await, so a call that arrives meanwhile shares this start.
        const starting: Promise<CuaToolClient> = (async () => {
          await options.permissions();
          return options.connect();
        })();
        client = starting;
        starting.catch(() => {
          if (client === starting) client = undefined;
        });
      }
      let result: CuaToolResult;
      try {
        const connected = await client;
        signal.throwIfAborted();
        result = await connected.call(name, args, signal);
      } catch (error) {
        if (signal.aborted || error instanceof HostScreenError) throw error;
        // A driver that crashed or hung starts fresh on the next call.
        release();
        throw new HostScreenError("Screen control stopped responding. Try again.");
      }
      if (result.isError) throw new HostScreenError(text(result) || `${name} failed`);
      return result;
    } finally {
      active -= 1;
      if (active === 0) {
        idle = setTimeout(release, options.idleMs ?? 5 * 60_000);
        idle.unref();
      }
    }
  }

  async function listApps(signal: AbortSignal): Promise<CuaApp[]> {
    const result = await call("list_apps", {}, signal);
    const apps = result.structuredContent?.apps;
    return Array.isArray(apps) ? (apps as CuaApp[]).filter((app) => app?.name) : [];
  }

  /** Only the exact name or bundle id the user approved; a near name could be another app. */
  function matchApp(apps: CuaApp[], query: string): CuaApp {
    const wanted = query.trim().toLowerCase();
    const ranked = [...apps].sort((a, b) => Number(b.running) - Number(a.running));
    const app =
      ranked.find((app) => app.name.toLowerCase() === wanted) ??
      ranked.find((app) => app.bundle_id?.toLowerCase() === wanted);
    if (app) return app;
    const near = [
      ...new Set(
        ranked.filter((app) => app.name.toLowerCase().includes(wanted)).map((app) => app.name),
      ),
    ].slice(0, 3);
    throw new HostScreenError(
      near.length
        ? `No app is named exactly "${query}". Installed apps with similar names: ${near.join(", ")}.`
        : `No app named "${query}" is installed. Ask the user for the app's exact name.`,
    );
  }

  async function frontWindow(
    pid: number,
    signal: AbortSignal,
    liveApp?: string,
  ): Promise<CuaWindow | undefined> {
    const result = await call("list_windows", { pid }, signal);
    const windows = (
      Array.isArray(result.structuredContent?.windows) ? result.structuredContent.windows : []
    ) as CuaWindow[];
    // The launcher and Notes are both floating panels. Never substitute the
    // launcher's search field for a Notes editor, or pick a hidden panel.
    if (liveApp === "com.raycast.macos") {
      const visible = windows.filter(
        (w) => w.pid === pid && w.is_on_screen && w.layer === 8 && w.title === "Notes",
      );
      return visible.length === 1 ? visible[0] : undefined;
    }
    const candidates = windows
      .filter((window) => window.pid === pid && (window.layer ?? 0) === 0)
      .sort(
        (a, b) =>
          Number(Boolean(b.is_on_screen)) - Number(Boolean(a.is_on_screen)) ||
          (b.z_index ?? 0) - (a.z_index ?? 0),
      );
    // Browsers keep toolbar strips and suggestion popups on layer 0 above the
    // main window. Prefer a reasonably sized visible window, else keep the old order.
    const largest = candidates.reduce(
      (max, window) => (window.is_on_screen ? Math.max(max, windowArea(window)) : max),
      0,
    );
    return (
      candidates.find((w) => w.is_on_screen && !isAuxiliaryWindow(w, largest)) ?? candidates[0]
    );
  }

  async function launch(app: CuaApp, signal: AbortSignal) {
    const launched = await call(
      "launch_app",
      app.bundle_id ? { bundle_id: app.bundle_id } : { name: app.name },
      signal,
    );
    return Number(launched.structuredContent?.pid) || 0;
  }

  function windowWithin(pid: number, ms: number, signal: AbortSignal) {
    return pollUntil(() => frontWindow(pid, signal), {
      intervalMs: 400,
      timeoutMs: ms,
      signal,
      onTimeout: () => undefined,
    });
  }

  async function resolveApp(
    query: string,
    scope: HostScreenScope,
    signal: AbortSignal,
  ): Promise<CuaApp> {
    const { pid: selectedPid, application } = scope;
    if (selectedPid && application) {
      const app = await bestEffort("look up selected app", application(selectedPid, signal));
      signal.throwIfAborted();
      if (app) {
        if (app.appId !== query) throw new HostScreenError(EXPIRED_LIVE_GRANT_MESSAGE);
        return { name: app.name, pid: selectedPid, bundle_id: app.appId, running: true };
      }
      // Cua also recognizes installed menu-bar apps outside the regular app list.
    }
    const apps = await listApps(signal);
    return matchApp(
      selectedPid
        ? apps.filter((a) => a.running && a.pid === selectedPid && a.bundle_id === query)
        : apps,
      query,
    );
  }

  async function target(
    query: string,
    scope: HostScreenScope,
    signal = scope.signal,
    reading = true,
  ): Promise<Target> {
    const selectedPid = scope.pid;
    const app = await resolveApp(query, scope, signal);
    if (app.running && app.pid === options.selfPid)
      throw new HostScreenError("Rakazo can't use its own window.");
    if (control && !app.running && !reading)
      throw new HostScreenError("Window changed. Observe again.");
    const pid = app.running ? app.pid : await launch(app, signal);
    if (!pid) throw new HostScreenError(`${app.name} did not open.`);
    // An app started in the background may open no window; launching it again asks it to
    // reopen one, as clicking its Dock icon does, still without bringing it to the front.
    const window =
      (selectedPid
        ? await frontWindow(pid, signal, app.bundle_id)
        : await windowWithin(pid, app.running ? 0 : LAUNCH_WAIT_MS, signal)) ??
      (!selectedPid &&
        (!control || reading) &&
        (await launch(app, signal)) &&
        (await windowWithin(pid, LAUNCH_WAIT_MS, signal)));
    if (!window)
      throw new HostScreenError(
        `${app.name} is open but shows no window. Ask the user to open one, then try again.`,
      );
    if (selectedPid) checkLiveWindow(app.bundle_id || app.name, window.title);
    return {
      name: app.name,
      bundleId: app.bundle_id,
      pid,
      windowId: window.window_id,
      title: window.title,
    };
  }

  async function observeTarget(
    found: Target,
    signal: AbortSignal,
    query?: string,
    live = false,
    owner?: HostScreenScope,
  ): Promise<HostScreenObservation> {
    const lease = owner && (await control?.observe(found, owner, signal));
    const result = await call(
      "get_window_state",
      {
        pid: found.pid,
        window_id: found.windowId,
        ...(live ? { include_screenshot: false } : {}),
        max_elements: live ? 1200 : HOST_SCREEN_MAX_ELEMENTS,
        max_image_dimension: HOST_SCREEN_MAX_IMAGE_DIMENSION,
        ...(query ? { query } : {}),
      },
      signal,
    );
    const structured = result.structuredContent ?? {};
    const snapshot = typeof structured.snapshot_id === "string" ? structured.snapshot_id : "";
    if (snapshot) snapshots.set(found.windowId, snapshot);
    else snapshots.delete(found.windowId);
    const { tree, treeComplete } = boundedHostScreenTree(
      typeof structured.tree_markdown === "string" ? structured.tree_markdown : text(result),
      structured.truncated === true,
    );
    const title =
      typeof structured.window_title === "string" && structured.window_title
        ? structured.window_title
        : found.title;
    if (live) checkLiveWindow(found.name, title);
    lease?.bind(tree, snapshot);
    const image = result.content?.find((block) => block.type === "image" && block.data);
    const size = imageSize(structured);
    return {
      app: found.name,
      ...(found.bundleId ? { bundleId: found.bundleId } : {}),
      ...(title ? { title } : {}),
      tree,
      ...(live && options.watch ? { canWatch: true } : {}),
      ...(live
        ? {
            treeComplete: treeComplete && !query,
            canPressKey: true,
            ...(lease
              ? {
                  backgroundPressElements: Array.from(lease.controls).flatMap(([id, value]) =>
                    value && value !== "foreground" ? [id] : [],
                  ),
                }
              : {}),
            guideWindow: String(found.windowId),
            snapshot: screenSnapshot(found.windowId, snapshot),
          }
        : {}),
      ...(!live && image?.data && size
        ? {
            image: {
              mimeType: image.mimeType === "image/jpeg" ? "image/jpeg" : "image/png",
              data: image.data,
              ...size,
            },
          }
        : {}),
    };
  }

  function token(found: Target, element: number | undefined) {
    if (element === undefined) return undefined;
    const snapshot = snapshots.get(found.windowId);
    if (!snapshot) throw new HostScreenError(`Observe ${found.name} before using element numbers.`);
    return `${snapshot}:${element}`;
  }

  async function perform(found: Target, action: HostScreenAction, signal: AbortSignal) {
    const window = { pid: found.pid, window_id: found.windowId };
    switch (action.kind) {
      case "click": {
        const element_token = token(found, action.element);
        if (!element_token && (action.x === undefined || action.y === undefined))
          throw new HostScreenError("click needs an element or both x and y.");
        if (action.double) {
          await call(
            "double_click",
            element_token ? { element_token } : { ...window, x: action.x, y: action.y },
            signal,
          );
          return;
        }
        await call(
          "click",
          {
            ...(element_token ? { element_token } : { ...window, x: action.x, y: action.y }),
            ...(action.button === "right" ? { button: "right" } : {}),
          },
          signal,
        );
        return;
      }
      case "type": {
        const element_token = token(found, action.element);
        await call(
          "type_text",
          { pid: found.pid, text: action.text, ...(element_token ? { element_token } : {}) },
          signal,
        );
        return;
      }
      case "set":
        await call(
          "set_value",
          { element_token: token(found, action.element), value: action.value },
          signal,
        );
        return;
      case "key": {
        const element_token = token(found, action.element);
        const target = { pid: found.pid, ...(element_token ? { element_token } : {}) };
        if (action.modifiers?.length)
          await call("hotkey", { ...target, keys: [...action.modifiers, action.key] }, signal);
        else await call("press_key", { ...target, key: action.key }, signal);
        return;
      }
      case "scroll": {
        const element_token = token(found, action.element);
        const at =
          element_token !== undefined
            ? { element_token }
            : action.x !== undefined && action.y !== undefined
              ? { window_id: found.windowId, x: action.x, y: action.y }
              : {};
        await call(
          "scroll",
          { pid: found.pid, direction: action.direction, amount: action.amount ?? 3, ...at },
          signal,
        );
        return;
      }
      case "menu":
        await call("invoke_menu", { ...window, path: action.path }, signal);
        return;
      case "wait":
        await sleep(action.ms, undefined, { signal });
        return;
    }
  }

  return {
    async *watch(scope, app) {
      if (!scope.snapshot || !options.watch || !scope.pid) return;
      for (const [windowId, entry] of watched) {
        if (
          entry.pid !== scope.pid ||
          entry.app !== app ||
          screenSnapshot(windowId, snapshots.get(windowId)) !== scope.snapshot
        )
          continue;
        scope.signal.throwIfAborted();
        for await (const frame of options.watch(entry.pid, windowId, scope.signal)) {
          const current = await frontWindow(entry.pid, scope.signal, entry.app);
          if (
            current?.window_id !== windowId ||
            screenSnapshot(windowId, snapshots.get(windowId)) !== scope.snapshot
          )
            return;
          checkLiveWindow(app, current.title);
          if (
            looksLikeCredential(frame.text) ||
            looksLikeCredential(frame.recognized) ||
            looksLikeCredential(current.title ?? "")
          )
            throw new HostScreenError(SENSITIVE_WINDOW_MESSAGE);
          yield frame.jpeg;
        }
        return;
      }
    },
    async observe(scope, app, observeOptions) {
      const found = await target(app, scope);
      const observation = await observeTarget(
        found,
        scope.signal,
        observeOptions?.query,
        scope.live,
        scope,
      );
      if (observation.canWatch) watched.set(found.windowId, { app, pid: found.pid });
      return observation;
    },
    act(scope, app, actions) {
      const requireOriginal = control?.capture();
      let failed = false;
      // Find the front window again each time: the last action may have closed the one it
      // acted on or opened another, like File > New replacing an Open panel.
      return actThenObserve(
        scope.signal,
        actions,
        async (action) => {
          failed = true;
          if (control && actions.length !== 1)
            throw new HostScreenError("Observe and perform one Mac action at a time.");
          const found = await target(app, scope, scope.signal, false);
          if (action.kind !== "wait") requireOriginal?.(found.windowId);
          checkScreenSnapshot(scope, found.windowId, snapshots.get(found.windowId));
          const dispatch = async (signal: AbortSignal) => {
            if (action.kind === "fill") {
              if (
                actions.length !== 1 ||
                !scope.snapshot ||
                !scope.liveGrant ||
                !scope.pid ||
                !scope.fill ||
                !(await scope.fill(found.pid, found.windowId, action.label, action.value, signal))
              )
                throw new HostScreenError("The field is no longer empty or available.");
              return;
            }
            await perform(found, action, signal);
          };
          if (!control || action.kind === "wait") await dispatch(scope.signal);
          else {
            const snapshot = snapshots.get(found.windowId);
            await control.execute(
              found,
              scope,
              snapshot,
              action,
              async (signal) => {
                const current = await frontWindow(found.pid, signal, found.bundleId);
                if (
                  current?.window_id !== found.windowId ||
                  current.title !== found.title ||
                  snapshots.get(found.windowId) !== snapshot
                )
                  throw new HostScreenError("Window changed. Observe again.");
              },
              dispatch,
            );
          }
          failed = false;
        },
        async (signal) => {
          if (control && failed) throw new HostScreenError("Observe again.");
          const found = await target(app, scope, signal, false);
          const result = await observeTarget(
            found,
            signal,
            undefined,
            Boolean(scope.snapshot),
            scope,
          );
          if (result.canWatch) watched.set(found.windowId, { app, pid: found.pid });
          return result;
        },
        Boolean(scope.snapshot),
      );
    },
    async close() {
      clearTimeout(idle);
      release();
    },
  };
}

function text(result: CuaToolResult) {
  return (result.content ?? [])
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function imageSize(structured: Record<string, unknown>) {
  const width = Number(structured.screenshot_width);
  const height = Number(structured.screenshot_height);
  return width > 0 && height > 0 ? { width, height } : undefined;
}
