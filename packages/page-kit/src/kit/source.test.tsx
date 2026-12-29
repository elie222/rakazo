// @vitest-environment ctrl-dom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WidgetPreview } from "./data.js";
import { SourceStamp } from "./dataviz.js";
import { useSource } from "./theme.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Seen = ReturnType<typeof useSource>;
type Declared = Record<string, unknown>;

let counter = 0;
const unmounts: (() => void)[] = [];
let posted: { type: string; id: string }[] = [];

function declare(entry: Declared): string {
  const id = `s${++counter}`;
  const sources = (globalThis as { __rakazoPageSources?: Declared }).__rakazoPageSources ?? {};
  sources[id] = entry;
  (globalThis as { __rakazoPageSources?: Declared }).__rakazoPageSources = sources;
  return id;
}

function mount(id: string, options?: { refreshSeconds?: number }) {
  const seen: { now?: Seen } = {};
  function Probe() {
    seen.now = useSource(id, options);
    return <i>{seen.now.status}</i>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  const unmount = () => act(() => root.unmount());
  unmounts.push(unmount);
  return { seen, unmount };
}

function answer(data: Record<string, unknown>, source: MessageEventSource | null = window) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  document.documentElement.setAttribute("data-live", "");
  posted = [];
  vi.spyOn(window, "postMessage").mockImplementation(((message: { type: string; id: string }) => {
    posted.push(message);
  }) as typeof window.postMessage);
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-live");
  Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
});

const live = (extra: Declared = {}) => ({
  snapshot: { total: 4 },
  asOf: "2026-10-30T00:00:00Z",
  live: { refreshSeconds: 60, ...extra },
});

it.each(["metrics", "list"])(
  "refreshes the %s widget preview without exposing unrelated values",
  (layout) => {
    const id = declare({
      ...live(),
      widget: { layout, fields: [{ label: "Demos", path: ["total"] }] },
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(<WidgetPreview source={id} />));
    unmounts.push(() => act(() => root.unmount()));
    expect(container.textContent).toContain("4");
    answer({
      type: "rakazo-page:source",
      id,
      ok: true,
      value: { total: 9, note: "internal" },
      asOf: "2026-10-31T11:59:00Z",
    });
    expect(container.textContent).toContain("9");
    expect(container.textContent).not.toContain("internal");
  },
);

describe("useSource", () => {
  it("stays on its snapshot and never asks the host when the page is not live", () => {
    const id = declare({ snapshot: { total: 4 }, asOf: "2026-10-30T00:00:00Z" });
    const { seen } = mount(id);
    expect(posted).toEqual([]);
    expect(seen.now).toMatchObject({
      value: { total: 4 },
      asOf: "2026-10-30T00:00:00Z",
      fresh: false,
      updating: false,
      status: "snapshot",
    });
  });

  it("keeps the snapshot when the host does not offer live values", () => {
    document.documentElement.removeAttribute("data-live");
    const id = declare(live());
    const { seen } = mount(id);
    advance(10 * 60_000);
    expect(posted).toEqual([]);
    expect(seen.now?.status).toBe("snapshot");
  });

  it("goes from snapshot to loading to live and names only the source in its request", () => {
    const id = declare(live());
    const { seen } = mount(id);
    expect(posted).toEqual([{ type: "rakazo-page:source-fetch", id }]);
    expect(seen.now).toMatchObject({ status: "loading", updating: true, fresh: false });
    expect(seen.now?.value).toEqual({ total: 4 });

    answer({
      type: "rakazo-page:source",
      id,
      ok: true,
      value: { total: 9 },
      asOf: "2026-10-31T11:59:00Z",
    });
    expect(seen.now).toMatchObject({
      status: "live",
      fresh: true,
      updating: false,
      value: { total: 9 },
      asOf: "2026-10-31T11:59:00Z",
    });
    expect(seen.now?.error).toBeUndefined();
  });

  it("cannot be made to send a tool or arguments, by the page or by what it declares", () => {
    const id = declare(live({ tool: "gmail.send", args: { to: "x" } }));
    mount(id, { refreshSeconds: 20, tool: "gmail.send", args: { to: "x" } } as never);
    expect(posted.length).toBeGreaterThan(0);
    for (const message of posted) expect(Object.keys(message).sort()).toEqual(["id", "type"]);
  });

  it("keeps the last good value when a refresh fails and reports only a known reason", () => {
    const id = declare(live());
    const { seen } = mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1, asOf: "2026-10-31T11:59:00Z" });
    act(() => seen.now?.refresh());
    answer({ type: "rakazo-page:source", id, ok: false, error: "user bob@example.com token abc" });
    expect(seen.now).toMatchObject({ status: "error", value: 1, fresh: true, error: "failed" });

    act(() => seen.now?.refresh());
    answer({ type: "rakazo-page:source", id, ok: false, error: "rate_limited" });
    expect(seen.now?.error).toBe("rate_limited");
  });

  it("refreshes by hand, and keeps a single request in flight", () => {
    const id = declare(live());
    const { seen } = mount(id);
    expect(posted).toHaveLength(1);
    act(() => seen.now?.refresh());
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(1);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(2);
  });

  it("times nothing itself: no timer runs, and no request follows an answer however long it waits", () => {
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const interval = vi.spyOn(globalThis, "setInterval");
    const id = declare(live({ refreshSeconds: 30 }));
    mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    advance(24 * 60 * 60_000);
    expect(posted).toHaveLength(1);
    expect(timeout).not.toHaveBeenCalled();
    expect(interval).not.toHaveBeenCalled();
  });

  it("takes a reading the host pushes when the server signals, without having asked", () => {
    const id = declare(live({ refreshSeconds: 30 }));
    const { seen } = mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    answer({
      type: "rakazo-page:source",
      id,
      ok: true,
      value: 2,
      asOf: "2026-10-31T12:01:00Z",
    });
    expect(posted).toHaveLength(1);
    expect(seen.now).toMatchObject({ status: "live", value: 2, asOf: "2026-10-31T12:01:00Z" });
    answer({ type: "rakazo-page:source", id, ok: false, error: "rate_limited" });
    expect(seen.now).toMatchObject({ status: "error", value: 2, error: "rate_limited" });
  });

  it("catches up when the page shows again only if a reading is due", () => {
    const id = declare(live({ refreshSeconds: 30 }));
    mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    setHidden(true);
    advance(10_000);
    setHidden(false);
    expect(posted).toHaveLength(1);
    setHidden(true);
    advance(10 * 60_000);
    expect(posted).toHaveLength(1);
    setHidden(false);
    expect(posted).toHaveLength(2);
  });

  it("starts after it is first shown when the page mounts hidden", () => {
    const id = declare(live());
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    mount(id);
    expect(posted).toEqual([]);
    setHidden(false);
    expect(posted).toHaveLength(1);
  });

  it("ignores answers from other frames and for other sources", () => {
    const id = declare(live());
    const other = declare(live());
    const { seen } = mount(id);
    const frame = document.createElement("iframe");
    document.body.append(frame);
    answer({ type: "rakazo-page:source", id, ok: true, value: "forged" }, frame.contentWindow);
    answer({ type: "rakazo-page:source", id: other, ok: true, value: "elsewhere" });
    expect(seen.now).toMatchObject({ status: "loading", value: { total: 4 } });
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    expect(seen.now?.value).toBe(1);
    frame.remove();
  });

  it("stops listening on unmount", () => {
    const id = declare(live({ refreshSeconds: 30 }));
    const { unmount } = mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    const removedDocument = vi.spyOn(document, "removeEventListener");
    const removedWindow = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(removedDocument).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(removedWindow).toHaveBeenCalledWith("message", expect.any(Function));
    advance(60 * 60_000);
    expect(posted).toHaveLength(1);
  });

  it("settles an in-flight read that finishes while unmounted and detaches afterward", () => {
    const id = declare(live());
    const removedWindow = vi.spyOn(window, "removeEventListener");
    mount(id).unmount();
    expect(removedWindow).not.toHaveBeenCalledWith("message", expect.any(Function));
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    expect(removedWindow).toHaveBeenCalledWith("message", expect.any(Function));
    const { seen } = mount(id);
    expect(posted).toHaveLength(1);
    expect(seen.now).toMatchObject({ status: "live", fresh: true, updating: false, value: 1 });
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(2);
  });

  it("keeps waiting for the original read when remounted before the host answers", () => {
    const id = declare(live());
    mount(id).unmount();
    const { seen } = mount(id);
    expect(posted).toHaveLength(1);
    expect(seen.now).toMatchObject({ status: "loading", fresh: false, updating: true });
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(1);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    expect(seen.now).toMatchObject({ status: "live", fresh: true, updating: false, value: 1 });
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(2);
  });

  it("does not stay updating when it unmounts during a refresh", () => {
    const id = declare(live());
    const first = mount(id);
    answer({ type: "rakazo-page:source", id, ok: true, value: 1 });
    act(() => first.seen.now?.refresh());
    first.unmount();
    answer({ type: "rakazo-page:source", id, ok: true, value: 2 });
    const { seen } = mount(id);
    expect(posted).toHaveLength(2);
    expect(seen.now).toMatchObject({ status: "live", fresh: true, updating: false, value: 2 });
    act(() => seen.now?.refresh());
    expect(posted).toHaveLength(3);
  });

  it("rejects an undeclared source", () => {
    expect(() => mount("nope")).toThrow(/no source with that id/);
  });
});

describe("SourceStamp with a source record", () => {
  const stampText = (source: Seen | undefined) => {
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => root.render(<SourceStamp source={source} />));
    unmounts.push(() => act(() => root.unmount()));
    return container;
  };

  it("shows loading, the live age and a failed refresh, and refreshes on request", () => {
    const id = declare(live());
    const { seen } = mount(id);
    expect(stampText(seen.now).textContent).toContain("Updating…");

    answer({ type: "rakazo-page:source", id, ok: true, value: 1, asOf: "2026-10-31T11:58:00Z" });
    const stamp = stampText(seen.now);
    expect(stamp.textContent).toContain("Updated 2 minutes ago");

    const refresh = stamp.querySelector("button");
    expect(refresh).not.toBeNull();
    act(() => refresh?.click());
    expect(posted).toHaveLength(2);

    answer({ type: "rakazo-page:source", id, ok: false, error: "failed" });
    expect(stampText(seen.now).textContent).toContain("Refresh failed, showing last value");
  });

  it("says why a viewer has no live value without any account detail", () => {
    const id = declare(live());
    const { seen } = mount(id);
    answer({ type: "rakazo-page:source", id, ok: false, error: "not_connected" });
    const text = stampText(seen.now).textContent ?? "";
    expect(text).toContain("Connect the app to see live data");
  });

  it("offers no refresh control for a snapshot", () => {
    const id = declare({ snapshot: 1, asOf: "2026-10-30" });
    const { seen } = mount(id);
    expect(stampText(seen.now).querySelector("button")).toBeNull();
  });
});
