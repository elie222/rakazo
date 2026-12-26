import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { CuaHostScreenOptions, CuaToolClient, CuaToolResult } from "./cua-host-screen.js";
import { createCuaHostScreen } from "./cua-host-screen.js";
import { HOST_SCREEN_MAX_TREE_CHARS, HostScreenError } from "./host-screen.js";

const scope = { botId: "bot-1", signal: new AbortController().signal };
const textEdit = { name: "TextEdit", bundle_id: "com.apple.TextEdit", pid: 41, running: true };
const windowState: CuaToolResult = {
  content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
  structuredContent: {
    snapshot_id: "s0000000a",
    tree_markdown: '- [0] AXWindow "Untitled"\n  - [1] AXTextArea',
    window_title: "Untitled",
    screenshot_width: 880,
    screenshot_height: 448,
  },
};

/** A driver that answers from `handlers` and records every call. */
function driver(
  handlers: Record<string, (args: Record<string, unknown>) => CuaToolResult>,
  watch?: CuaHostScreenOptions["watch"],
) {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const client: CuaToolClient = {
    call: async (name, args) => {
      calls.push([name, args]);
      const handler = handlers[name];
      return handler ? handler(args) : { structuredContent: {} };
    },
    close: vi.fn(async () => undefined),
  };
  const connect = vi.fn(async () => client);
  const permissions = vi.fn(async () => undefined);
  const screen = createCuaHostScreen({ watch, connect, permissions, selfPid: 99, idleMs: 60_000 });
  return { screen, calls, client, connect, permissions };
}

const runningTextEdit = {
  list_apps: () => ({ structuredContent: { apps: [textEdit] } }),
  list_windows: () => ({
    structuredContent: {
      windows: [
        { window_id: 7, pid: 41, layer: 0, is_on_screen: false, z_index: 90, title: "Panel" },
        { window_id: 8, pid: 41, layer: 0, is_on_screen: true, z_index: 10, title: "Untitled" },
      ],
    },
  }),
  get_window_state: () => windowState,
};

describe("Cua host screen", () => {
  it("checks the granted snapshot before filling and never falls back to replacing text", async () => {
    const { screen, calls } = driver(runningTextEdit);
    const fill = vi.fn(async () => false);
    const live = { ...scope, pid: 41, live: true, liveGrant: "grant", fill };
    const { snapshot } = await screen.observe(live, textEdit.bundle_id);
    const action = { kind: "fill" as const, label: "Supplier", value: "Birch" };
    await screen.act({ ...live, snapshot: "stale" }, textEdit.bundle_id, [action]);
    expect(fill).not.toHaveBeenCalled();
    const result = await screen.act({ ...live, snapshot }, textEdit.bundle_id, [action]);
    expect(fill).toHaveBeenCalledWith(41, 8, "Supplier", "Birch", expect.any(AbortSignal));
    expect(result.completed).toBe(0);
    expect(calls.some(([name]) => name === "set_value" || name === "type_text")).toBe(false);
    await screen.close();
  });

  it("keeps Notes actions out of the Raycast launcher when the floating editor disappears", async () => {
    const app = "com.raycast.macos";
    const live = {
      ...scope,
      live: true,
      pid: 41,
      application: async () => ({ appId: app, name: "Raycast" }),
    };
    const notes = { window_id: 9, pid: 41, layer: 8, is_on_screen: true, title: "Notes" };
    const { screen, calls } = driver({
      ...runningTextEdit,
      list_windows: () => ({
        structuredContent: { windows: [{ ...notes, window_id: 8, title: "Main Window" }, notes] },
      }),
    });
    const { snapshot } = await screen.observe(live, app);
    expect(calls.at(-1)?.[1].window_id).toBe(9);
    notes.is_on_screen = false;
    const result = await screen.act({ ...live, snapshot }, app, [{ kind: "click", element: 1 }]);
    expect(result.completed).toBe(0);
    expect(calls.some(([name]) => name === "click")).toBe(false);
    await screen.close();
  });
  describe("picking a browser's main window", () => {
    const main = {
      window_id: 8,
      pid: 41,
      layer: 0,
      is_on_screen: true,
      z_index: 10,
      title: "Start Page",
      bounds: { x: 0, y: 38, width: 1556, height: 900 },
    };
    async function observedWindow(windows: Array<Record<string, unknown>>) {
      const { screen, calls } = driver({
        ...runningTextEdit,
        list_windows: () => ({ structuredContent: { windows } }),
      });
      await screen.observe({ ...scope, live: true, pid: 41 }, textEdit.bundle_id);
      await screen.close();
      return calls.find(([name]) => name === "get_window_state")?.[1].window_id;
    }

    it("skips a toolbar strip above the main window", async () => {
      const strip = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "",
        bounds: { x: 0, y: 38, width: 1556, height: 63 },
      };
      expect(await observedWindow([strip, main])).toBe(8);
    });

    it("skips an address-bar suggestion popup above the main window", async () => {
      const popup = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "",
        bounds: { x: 120, y: 90, width: 620, height: 240 },
      };
      expect(await observedWindow([main, popup])).toBe(8);
    });

    it("keeps a reasonably sized dialog on top of the main window", async () => {
      const dialog = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "Open",
        bounds: { x: 300, y: 200, width: 900, height: 560 },
      };
      expect(await observedWindow([main, dialog])).toBe(9);
    });

    it("keeps a smaller titled document in front of a larger one", async () => {
      const document = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "Notes.txt",
        bounds: { x: 200, y: 150, width: 600, height: 400 },
      };
      expect(await observedWindow([main, document])).toBe(9);
    });

    it("skips a titled toolbar strip above the main window", async () => {
      const strip = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "Start Page",
        bounds: { x: 0, y: 38, width: 1556, height: 63 },
      };
      expect(await observedWindow([strip, main])).toBe(8);
    });

    it("still picks a small window when it is the only one", async () => {
      const small = { ...main, title: "", bounds: { x: 0, y: 38, width: 1556, height: 63 } };
      expect(await observedWindow([small])).toBe(8);
    });

    it("does not let non-finite bounds disable popup filtering", async () => {
      const malformed = {
        ...main,
        window_id: 7,
        z_index: 5,
        title: "",
        bounds: { x: 0, y: 0, width: Number.NaN, height: 100 },
      };
      const popup = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "",
        bounds: { x: 120, y: 90, width: 620, height: 240 },
      };
      expect(await observedWindow([malformed, main, popup])).toBe(8);
    });

    it("does not treat a window with incomplete bounds as a strip", async () => {
      const incomplete = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "Start Page",
        bounds: { x: 0, y: 38, width: 1556 },
      };
      expect(await observedWindow([main, incomplete])).toBe(9);
    });

    it("does not skip a small private window in front of the main window", async () => {
      const privateWindow = {
        ...main,
        window_id: 9,
        z_index: 20,
        title: "Incognito",
        bounds: { x: 400, y: 240, width: 420, height: 280 },
      };
      const { screen } = driver({
        ...runningTextEdit,
        list_windows: () => ({ structuredContent: { windows: [main, privateWindow] } }),
      });
      await expect(
        screen.observe({ ...scope, live: true, pid: 41 }, textEdit.bundle_id),
      ).rejects.toThrow("Private window.");
      await screen.close();
    });
  });

  it("only reads the selected process when app names collide and never relaunches it", async () => {
    const other = { ...textEdit, pid: 52, bundle_id: "other.TextEdit" };
    const { screen, calls } = driver({
      ...runningTextEdit,
      list_apps: () => ({ structuredContent: { apps: [other, textEdit] } }),
    });
    await expect(
      screen.observe({ ...scope, live: true, pid: 41 }, other.bundle_id),
    ).rejects.toThrow(HostScreenError);
    await screen.observe({ ...scope, live: true, pid: 41 }, textEdit.bundle_id);
    expect(calls.find(([name]) => name === "list_windows")?.[1].pid).toBe(41);
    await expect(
      screen.observe({ ...scope, live: true, pid: 43 }, textEdit.bundle_id),
    ).rejects.toThrow(HostScreenError);
    expect(calls.at(-1)?.[0]).toBe("list_apps");
    await screen.close();
  });
  it("rechecks the selected process before acting even when its display name stays the same", async () => {
    const { screen, calls } = driver(runningTextEdit);
    let appId = textEdit.bundle_id;
    const live = {
      ...scope,
      live: true,
      pid: 41,
      application: async () => ({ appId, name: "TextEdit" }),
    };
    const { snapshot } = await screen.observe(live, textEdit.bundle_id);
    expect(calls.map(([name]) => name)).toEqual(["list_windows", "get_window_state"]);
    appId = "other.TextEdit";
    const result = await screen.act({ ...live, snapshot }, textEdit.bundle_id, [
      { kind: "click", element: 1 },
    ]);
    expect(result.completed).toBe(0);
    expect(calls).toHaveLength(2);
    await expect(
      screen.observe({ ...live, pid: 42, application: async () => undefined }, textEdit.bundle_id),
    ).rejects.toThrow(HostScreenError);
    expect(calls.at(-1)?.[0]).toBe("list_apps");
    await screen.close();
  });

  it("uses the driver after a helper failure only for the granted process and a live signal", async () => {
    const { screen, calls } = driver(runningTextEdit);
    const live = {
      ...scope,
      live: true,
      pid: 41,
      application: async () => {
        throw new Error("helper stopped");
      },
    };
    expect((await screen.observe(live, textEdit.bundle_id)).snapshot).toBeTruthy();
    await expect(screen.observe({ ...live, pid: 42 }, textEdit.bundle_id)).rejects.toThrow(
      HostScreenError,
    );
    const controller = new AbortController();
    const before = calls.length;
    await expect(
      screen.observe(
        {
          ...live,
          signal: controller.signal,
          application: async () => {
            controller.abort();
            throw controller.signal.reason;
          },
        },
        textEdit.bundle_id,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(before);
    await screen.close();
  });

  it("blocks private titles on a returned snapshot and during a live stream", async () => {
    let title = "Untitled";
    let snapshotTitle = "Incognito";
    const { screen, calls } = driver(
      {
        ...runningTextEdit,
        list_windows: () => ({
          structuredContent: { windows: [{ window_id: 8, pid: 41, title }] },
        }),
        get_window_state: () => ({
          structuredContent: { ...windowState.structuredContent, window_title: snapshotTitle },
        }),
      },
      async function* () {
        title = "Private Browsing";
        yield { jpeg: "private", text: "", recognized: "" };
      },
    );
    const live = { ...scope, live: true, pid: 41 };
    await expect(screen.observe(live, textEdit.bundle_id)).rejects.toThrow("Private window");
    snapshotTitle = title;
    const { snapshot } = await screen.observe(live, textEdit.bundle_id);
    const frames = screen.watch!({ ...live, snapshot }, textEdit.bundle_id);
    await expect(frames[Symbol.asyncIterator]().next()).rejects.toThrow("Private window");
    await expect(screen.observe(live, textEdit.bundle_id)).rejects.toThrow("Private window");
    const result = await screen.act({ ...live, snapshot }, textEdit.bundle_id, [
      { kind: "click", element: 1 },
    ]);
    expect(result.completed).toBe(0);
    expect(calls.some(([name]) => name === "click")).toBe(false);
    await screen.close();
  });

  it("reports driver and local truncation separately from the displayed text", async () => {
    const state = { ...windowState.structuredContent, truncated: false, tree_markdown: "Open" };
    const { screen, calls } = driver({
      ...runningTextEdit,
      get_window_state: () => ({ structuredContent: state }),
    });
    const complete = async () =>
      (await screen.observe({ ...scope, live: true }, "TextEdit")).treeComplete;
    expect(await complete()).toBe(true);
    expect(calls.at(-1)).toEqual([
      "get_window_state",
      expect.objectContaining({ include_screenshot: false }),
    ]);
    state.truncated = true;
    expect(await complete()).toBe(false);
    state.truncated = false;
    state.tree_markdown = "x".repeat(HOST_SCREEN_MAX_TREE_CHARS + 1);
    expect(await complete()).toBe(false);
    await screen.close();
  });

  it.each(["text", "recognized"])(
    "blocks a credential visible only in the frame’s %s",
    async (field) => {
      const { screen } = driver(runningTextEdit, async function* () {
        yield { jpeg: "first", text: "safe", recognized: "safe" };
        yield {
          jpeg: "second",
          text: "safe",
          recognized: "safe",
          [field]: `ghp_${"a".repeat(36)}`,
        };
      });
      const live = { ...scope, live: true, pid: 41 };
      const { snapshot } = await screen.observe(live, textEdit.bundle_id);
      const frames = screen.watch!({ ...live, snapshot }, textEdit.bundle_id)[
        Symbol.asyncIterator
      ]();
      expect((await frames.next()).value).toBe("first");
      await expect(frames.next()).rejects.toThrow(/password or key/);
      await screen.close();
    },
  );

  it("binds window images to the observed app and snapshot", async () => {
    const { screen } = driver(runningTextEdit, async function* (pid, id) {
      yield { jpeg: `${pid}/${id}`, text: "safe", recognized: "safe" };
    });
    const { snapshot } = await screen.observe({ ...scope, live: true }, "TextEdit");
    const read = async (app: string, token = snapshot) => {
      const values = [];
      for await (const frame of screen.watch!({ ...scope, pid: 41, snapshot: token }, app))
        values.push(frame);
      return values;
    };
    expect(await read("Other")).toEqual([]);
    expect(await read("TextEdit", "stale")).toEqual([]);
    expect(await read("TextEdit")).toEqual(["41/8"]);
    await screen.close();
  });

  it("checks permissions before starting the driver, then observes the app's front window", async () => {
    const { screen, calls, connect, permissions } = driver(runningTextEdit);
    const observed = await screen.observe(scope, "textedit", { query: "Hello" });
    expect(permissions).toHaveBeenCalledBefore(connect);
    expect(observed).toEqual({
      app: "TextEdit",
      bundleId: textEdit.bundle_id,
      title: "Untitled",
      tree: '- [0] AXWindow "Untitled"\n  - [1] AXTextArea',
      image: { mimeType: "image/png", data: "iVBORw0KGgo=", width: 880, height: 448 },
    });
    expect(calls.at(-1)).toEqual([
      "get_window_state",
      expect.objectContaining({ pid: 41, window_id: 8, query: "Hello" }),
    ]);
    await screen.observe(scope, "TextEdit");
    expect(connect).toHaveBeenCalledOnce();
  });

  it("refuses a permission the OS has not granted without starting the driver", async () => {
    const { screen, connect, permissions } = driver(runningTextEdit);
    permissions.mockRejectedValueOnce(new HostScreenError("allow Rakazo"));
    await expect(screen.observe(scope, "TextEdit")).rejects.toThrow("allow Rakazo");
    expect(connect).not.toHaveBeenCalled();
  });

  it("drives only the exact app named, never a near match or itself", async () => {
    const { screen, calls } = driver({
      ...runningTextEdit,
      list_apps: () => ({
        structuredContent: {
          apps: [
            textEdit,
            { name: "Terminal", pid: 50, running: true },
            { name: "Rakazo", pid: 99, running: true },
          ],
        },
      }),
    });
    await expect(screen.observe(scope, "Photoshop")).rejects.toThrow(
      'No app named "Photoshop" is installed.',
    );
    await expect(screen.observe(scope, "Text")).rejects.toThrow(
      'No app is named exactly "Text". Installed apps with similar names: TextEdit.',
    );
    await expect(screen.observe(scope, "T")).rejects.toThrow("TextEdit, Terminal");
    await expect(screen.observe(scope, "Rakazo")).rejects.toThrow(
      "Rakazo can't use its own window.",
    );
    await expect(screen.observe(scope, "com.apple.textedit")).resolves.toMatchObject({
      app: "TextEdit",
    });
    expect(calls.filter(([name]) => name === "list_windows")).toHaveLength(1);
  });

  it("opens an app in the background and asks it to reopen when it shows no window", async () => {
    let launches = 0;
    const { screen, calls } = driver({
      ...runningTextEdit,
      list_apps: () => ({ structuredContent: { apps: [{ ...textEdit, pid: 0, running: false }] } }),
      launch_app: () => {
        launches += 1;
        return { structuredContent: { pid: 41 } };
      },
      list_windows: () =>
        launches < 2 ? { structuredContent: { windows: [] } } : runningTextEdit.list_windows(),
    });
    vi.useFakeTimers();
    try {
      const observed = screen.observe(scope, "TextEdit");
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(observed).resolves.toMatchObject({ app: "TextEdit" });
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter(([name]) => name === "launch_app")).toEqual([
      ["launch_app", { bundle_id: "com.apple.TextEdit" }],
      ["launch_app", { bundle_id: "com.apple.TextEdit" }],
    ]);
  });

  it("acts on element numbers from the latest observation and returns the window afterwards", async () => {
    const { screen, calls } = driver(runningTextEdit);
    await screen.observe(scope, "TextEdit");
    calls.length = 0;
    const result = await screen.act(scope, "TextEdit", [
      { kind: "click", element: 1 },
      { kind: "click", x: 10, y: 20, double: true },
      { kind: "click", element: 1, button: "right" },
      { kind: "type", text: "Hello", element: 1 },
      { kind: "set", element: 1, value: "Bold" },
      { kind: "key", key: "return" },
      { kind: "key", key: "n", modifiers: ["cmd", "shift"] },
      { kind: "scroll", direction: "down", element: 1 },
      { kind: "menu", path: ["Format", "Font", "Bold"] },
    ]);
    expect(result).toMatchObject({ completed: 9, observation: { app: "TextEdit" } });
    expect(result.error).toBeUndefined();
    const actions = calls.filter(
      ([name]) => !["list_apps", "list_windows", "get_window_state"].includes(name),
    );
    expect(actions).toEqual([
      ["click", { element_token: "s0000000a:1" }],
      ["double_click", { pid: 41, window_id: 8, x: 10, y: 20 }],
      ["click", { element_token: "s0000000a:1", button: "right" }],
      ["type_text", { pid: 41, text: "Hello", element_token: "s0000000a:1" }],
      ["set_value", { element_token: "s0000000a:1", value: "Bold" }],
      ["press_key", { pid: 41, key: "return" }],
      ["hotkey", { pid: 41, keys: ["cmd", "shift", "n"] }],
      ["scroll", { pid: 41, direction: "down", amount: 3, element_token: "s0000000a:1" }],
      ["invoke_menu", { pid: 41, window_id: 8, path: ["Format", "Font", "Bold"] }],
    ]);
  });

  it("follows the front window when an action replaces it", async () => {
    let opened = false;
    const { screen, calls } = driver({
      ...runningTextEdit,
      list_windows: () => ({
        structuredContent: {
          windows: [{ window_id: opened ? 9 : 8, pid: 41, layer: 0, is_on_screen: true }],
        },
      }),
      invoke_menu: () => {
        opened = true;
        return { structuredContent: {} };
      },
    });
    await screen.act(scope, "TextEdit", [
      { kind: "menu", path: ["File", "New"] },
      { kind: "scroll", direction: "down", x: 5, y: 5 },
    ]);
    expect(calls.find(([name]) => name === "scroll")?.[1]).toMatchObject({ window_id: 9 });
    expect(calls.at(-1)).toEqual(["get_window_state", expect.objectContaining({ window_id: 9 })]);
  });

  it("stops at the first refused action and reports why, with the window after it", async () => {
    const { screen, calls } = driver({
      ...runningTextEdit,
      type_text: () => ({ isError: true, content: [{ type: "text", text: "Nothing was sent." }] }),
    });
    const result = await screen.act(scope, "TextEdit", [
      { kind: "key", key: "tab" },
      { kind: "type", text: "Hello" },
      { kind: "key", key: "return" },
    ]);
    expect(result).toMatchObject({
      completed: 1,
      error: "Nothing was sent.",
      observation: { app: "TextEdit" },
    });
    expect(calls.filter(([name]) => name === "press_key")).toHaveLength(1);
  });

  it("keeps the count of actions that ran when the window is gone afterwards", async () => {
    let closed = false;
    const { screen } = driver({
      ...runningTextEdit,
      list_windows: () =>
        closed ? { structuredContent: { windows: [] } } : runningTextEdit.list_windows(),
      invoke_menu: () => {
        closed = true;
        return { structuredContent: {} };
      },
    });
    await expect(
      screen.act(scope, "TextEdit", [{ kind: "menu", path: ["File", "Close"] }]),
    ).resolves.toEqual({
      completed: 1,
      error: "TextEdit is open but shows no window. Ask the user to open one, then try again.",
    });
  });

  it("asks for an observation before element numbers mean anything", async () => {
    const { screen } = driver(runningTextEdit);
    const result = await screen.act(scope, "TextEdit", [{ kind: "click", element: 3 }]);
    expect(result).toMatchObject({
      completed: 0,
      error: "Observe TextEdit before using element numbers.",
    });
  });

  it("restarts a driver that stopped responding", async () => {
    const { screen, client, connect } = driver(runningTextEdit);
    const call = vi.spyOn(client, "call").mockRejectedValueOnce(new Error("EPIPE"));
    await expect(screen.observe(scope, "TextEdit")).rejects.toThrow(
      "Screen control stopped responding. Try again.",
    );
    expect(client.close).toHaveBeenCalled();
    call.mockRestore();
    await expect(screen.observe(scope, "TextEdit")).resolves.toMatchObject({ app: "TextEdit" });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("starts one driver for calls that arrive before it is running", async () => {
    const { screen, client, connect, permissions } = driver(runningTextEdit);
    const granted = deferred<undefined>();
    permissions.mockImplementationOnce(() => granted.promise);
    const first = screen.observe(scope, "TextEdit");
    const second = screen.observe(scope, "TextEdit");
    granted.resolve(undefined);
    await expect(Promise.all([first, second])).resolves.toMatchObject([
      { app: "TextEdit" },
      { app: "TextEdit" },
    ]);
    expect(permissions).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenCalledOnce();
    await screen.close();
    await vi.waitFor(() => expect(client.close).toHaveBeenCalledOnce());
  });

  it("retries the start for every waiting call after a failed connect", async () => {
    const { screen, connect } = driver(runningTextEdit);
    connect.mockRejectedValueOnce(new Error("spawn failed"));
    const failures = await Promise.allSettled([
      screen.observe(scope, "TextEdit"),
      screen.observe(scope, "TextEdit"),
    ]);
    expect(failures.map((failure) => failure.status)).toEqual(["rejected", "rejected"]);
    await expect(screen.observe(scope, "TextEdit")).resolves.toMatchObject({ app: "TextEdit" });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("closes the driver once it sits idle", async () => {
    vi.useFakeTimers();
    try {
      const { screen, client } = driver(runningTextEdit);
      await screen.observe(scope, "TextEdit");
      expect(client.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("rejects a live click when a different observation has replaced the numbered controls", async () => {
  let id = "first";
  const { screen, calls } = driver({
    ...runningTextEdit,
    get_window_state: () => ({
      ...windowState,
      structuredContent: { ...windowState.structuredContent, snapshot_id: id },
    }),
  });
  const view = await screen.observe({ ...scope, live: true }, "TextEdit");
  expect(view.image).toBeUndefined();
  id = "second";
  await screen.observe(scope, "TextEdit");
  const result = await screen.act({ ...scope, snapshot: view.snapshot }, "TextEdit", [
    { kind: "click", element: 1 },
  ]);
  expect(result.completed).toBe(0);
  expect(calls.map(([name]) => name)).not.toContain("click");
  await screen.close();
});
