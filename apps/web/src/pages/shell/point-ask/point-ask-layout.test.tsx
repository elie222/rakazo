// @vitest-environment ctrl-dom

import type { RakazoDesktopPointAsk } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { PointAskLayout } from "./point-ask-layout";
import type { PointAsk } from "./use-point-ask";

it.each(["composing", "panel"] as const)(
  "leaves what was picked to the chip on screen while %s",
  async (phase) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    const navigate = vi.fn();
    const pointAsk = {
      bridge: { layout: vi.fn(async () => {}) } as unknown as RakazoDesktopPointAsk,
      state: {
        session: 2,
        phase,
        botId: "bot-1",
        sources: [
          { key: "pick-1", source: { app: "Chromium", role: "text", label: "Search mail" } },
          {
            key: "pick-2",
            source: { app: "Maps", role: "region", label: "Region of Maps" },
            crop: "data:image/png;base64,crop",
          },
        ],
      },
      bots: [{ id: "bot-1", name: "Bot", color: "#123456" }],
      active: undefined,
      navigate,
      icons: new Map(),
      since: null,
      sending: false,
    } as unknown as PointAsk;
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <PointAskLayout pointAsk={pointAsk} transcript={null} composer={<textarea />} />,
        ),
      );
      if (phase === "composing") expect(navigate).toHaveBeenCalledWith("/app/bot-1");
      else expect(navigate).not.toHaveBeenCalled();
      expect(host.querySelector("textarea")).not.toBeNull();
      expect(host.textContent).not.toContain("Search mail");
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector(".glass")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);

it("keeps the focused draft when live control becomes available or goes away", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const active = { id: "bot", name: "Bot" };
  const pointAsk = {
    bridge: { layout: vi.fn(async () => {}) },
    state: {
      session: 2,
      phase: "composing",
      botId: active.id,
      liveDeviceId: "device",
      sources: [{ key: "pick", source: { app: "Notes", role: "text", label: "Title" } }],
    },
    active,
    bots: [active],
    navigate: vi.fn(),
  } as unknown as PointAsk;
  const show = (live: boolean) =>
    act(async () =>
      root.render(
        <PointAskLayout
          pointAsk={{ ...pointAsk, live }}
          transcript={null}
          composer={<textarea name="chat-message" />}
        />,
      ),
    );
  try {
    await show(false);
    const input = host.querySelector("textarea")!;
    input.focus();
    input.value = "unsent draft";
    await show(true);
    expect(host.querySelector("button")).not.toBeNull();
    expect(document.activeElement).toBe(input);
    await show(false);
    expect(host.querySelector("textarea")?.value).toBe("unsent draft");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("types what the user typed over the picker once the composer can take it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const insert = vi.fn(() => !host.querySelector("textarea")?.disabled);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(document, "execCommand", { value: insert, configurable: true });
  const pointAsk = (typed: string, session = 3) =>
    ({
      bridge: { layout: vi.fn(async () => {}) } as unknown as RakazoDesktopPointAsk,
      state: { session, phase: "composing", botId: null, sources: [], typed },
      bots: [{ id: "bot-1", name: "Bot", color: "#123456" }],
      active: undefined,
      navigate: vi.fn(),
      icons: new Map(),
      since: null,
      sending: false,
    }) as unknown as PointAsk;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (typed: string, session?: number, disabled = false) =>
    act(async () =>
      root.render(
        <PointAskLayout
          pointAsk={pointAsk(typed, session)}
          transcript={null}
          composer={<textarea name="chat-message" disabled={disabled} />}
        />,
      ),
    );
  try {
    await show("w", 3, true);
    await show("w");
    await show("wh");
    await show("wh");
    await show("x", 4);
    const landed = insert.mock.calls.filter((_call, index) => insert.mock.results[index]?.value);
    expect(landed.map((call) => (call as unknown[])[2])).toEqual(["w", "h", "x"]);
    expect(document.activeElement?.getAttribute("name")).toBe("chat-message");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("waits for desktop launch state before showing chat requirements", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const pointAsk = {
    bridge: {},
    state: { session: 0, phase: "picking", botId: null, sources: [] },
    bots: [],
  } as unknown as PointAsk;
  try {
    await act(async () =>
      root.render(<PointAskLayout pointAsk={pointAsk} transcript={null} composer={null} />),
    );
    expect(host.childElementCount).toBe(0);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
