// @vitest-environment jsdom
import type { ThreadMessage } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { shownAskRequests } from "../chat/use-transcript-view";
import { PointPanelContext } from "../point-ask/point-panel-context";
import { pointPanelParts } from "../point-ask/point-panel-parts";
import { PendingAsks } from "./pending-asks";

/** An observer whose rows report the sizes a test gives them. */
class FakeObserver {
  static latest: FakeObserver;
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit,
  ) {
    FakeObserver.latest = this;
  }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  show(id: string, sizes: { row: number; shown: number; root: number }) {
    const entry = {
      target: scroller.querySelector(`[data-message-id="${id}"]`),
      intersectionRatio: sizes.shown / sizes.row,
      intersectionRect: { height: sizes.shown },
      rootBounds: { height: sizes.root },
    } as unknown as IntersectionObserverEntry;
    act(() => this.callback([entry], this as unknown as IntersectionObserver));
  }
}

let scroller: HTMLDivElement;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  scroller = document.createElement("div");
  scroller.style.scrollPaddingTop = "80px";
  scroller.style.scrollPaddingBottom = "28px";
  scroller.innerHTML = `<div data-message-id="form"></div><div data-message-id="size"></div>`;
  container = document.createElement("div");
  document.body.append(scroller, container);
  root = createRoot(container);
  render();
});

function render(since?: number) {
  const pendingAsks = (
    <PendingAsks
      requests={[
        { messageId: "form", text: "Fill in the form", seq: 3 },
        { messageId: "size", text: "Which size?", seq: 6 },
      ]}
      scrollRef={{ current: scroller }}
      onOpen={() => undefined}
    />
  );
  act(() =>
    root.render(
      since === undefined ? (
        pendingAsks
      ) : (
        <PointPanelContext value={{ icons: new Map(), since, ...pointPanelParts }}>
          {pendingAsks}
        </PointPanelContext>
      ),
    ),
  );
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  scroller.remove();
  vi.unstubAllGlobals();
});

const pill = () => container.querySelector('[data-testid="pending-ask"]')?.textContent;

it("leaves the area behind the floating header and composer out of the visible area", () => {
  expect(FakeObserver.latest.options).toMatchObject({
    root: scroller,
    rootMargin: "-80px 0px -28px 0px",
  });
});

it("moves on to the next request while a request taller than the transcript is on screen", () => {
  expect(pill()).toBe("Fill in the form+1");
  FakeObserver.latest.show("form", { row: 1200, shown: 400, root: 400 });
  expect(pill()).toBe("Which size?");
  FakeObserver.latest.show("form", { row: 1200, shown: 100, root: 400 });
  expect(pill()).toBe("Fill in the form+1");
});

it("keeps the shortcut of a short request that is mostly covered", () => {
  FakeObserver.latest.show("form", { row: 100, shown: 60, root: 400 });
  expect(pill()).toBe("Which size?");
  FakeObserver.latest.show("form", { row: 100, shown: 40, root: 400 });
  expect(pill()).toBe("Fill in the form+1");
});

it("offers only the current exchange's requests in Point and Ask", () => {
  render(5);
  expect(pill()).toBe("Which size?");
});

const ask = (id: string, runId: string, callId?: string, seq = 1): ThreadMessage => ({
  id,
  threadId: "thread",
  seq,
  role: "bot",
  runId,
  callId,
  createdAt: "2026-01-01T10:00:00.000Z",
  blocks: [{ kind: "ask", text: id, status: "pending" }],
});

it("offers a request older than the loaded messages", () => {
  const loaded = [ask("recent", "second", undefined, 90)];
  const run = { botId: "bot", status: "waiting_input", userId: "me" };
  const snapshot = {
    messages: loaded,
    openRequests: [ask("older", "first", undefined, 3), ...loaded],
    activeRuns: [
      { ...run, id: "first" },
      { ...run, id: "second" },
    ],
  } as unknown as Parameters<typeof shownAskRequests>[0];

  expect(shownAskRequests(snapshot, loaded, "me").map(({ messageId }) => messageId)).toEqual([
    "older",
    "recent",
  ]);
});

it("leaves out a request that a voice call's row absorbed", () => {
  const messages = [ask("in-chat", "typed"), ask("in-call", "spoken", "call-1")];
  const run = { botId: "bot", status: "waiting_input", userId: "me" };
  const snapshot = {
    messages,
    activeRuns: [
      { ...run, id: "typed" },
      { ...run, id: "spoken" },
    ],
  } as unknown as Parameters<typeof shownAskRequests>[0];

  expect(shownAskRequests(snapshot, messages, "me")).toEqual([
    { messageId: "in-chat", text: "in-chat", seq: 1 },
  ]);
});
