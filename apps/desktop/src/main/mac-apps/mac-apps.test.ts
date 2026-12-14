import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacAppHandler } from "./mac-apps.js";
import { createMacApps, reviewPages } from "./mac-apps.js";
import { createNotesHandler } from "./notes.js";

const caller = (sender = {} as WebContents) => ({ sender, senderFrame: null }) as IpcCaller;

function bridge(handler: MacAppHandler, stillFromApp = () => true) {
  return createMacApps({
    handlers: { calendar: handler },
    helper: vi.fn(),
    confirm: vi.fn(),
    stillFromApp,
    report: vi.fn(),
  });
}

const performs = (result = { status: "ok", data: {} } as const) => {
  const perform = vi.fn(async () => result);
  return { perform, handler: { prepare: async () => ({ perform }) } };
};

describe("createMacApps", () => {
  it("runs a ticket once, and only for the page that prepared it", async () => {
    const { perform, handler } = performs();
    const macApps = bridge(handler);
    const page = caller();
    const prepared = await macApps.prepare(page, { kind: "calendar", operation: {} });
    if (!("ticket" in prepared)) throw new Error("expected a ticket");

    expect(await macApps.perform(caller(), prepared.ticket)).toEqual({ status: "unavailable" });
    expect(await macApps.perform(page, prepared.ticket)).toEqual({ status: "unavailable" });
    expect(perform).not.toHaveBeenCalled();

    const again = await macApps.prepare(page, { kind: "calendar", operation: {} });
    if (!("ticket" in again)) throw new Error("expected a ticket");
    expect(await macApps.perform(page, again.ticket)).toEqual({ status: "ok", data: {} });
    expect(await macApps.perform(page, again.ticket)).toEqual({ status: "unavailable" });
    expect(perform).toHaveBeenCalledTimes(1);
  });

  it("issues no ticket once the window has moved to another server", async () => {
    const macApps = bridge(performs().handler, () => false);
    expect(await macApps.prepare(caller(), { kind: "calendar", operation: {} })).toEqual({
      status: "unavailable",
    });
  });

  it("answers unsupported for a kind this build has no handler for", async () => {
    const macApps = bridge(performs().handler);
    expect(await macApps.prepare(caller(), { kind: "toString", operation: {} })).toEqual({
      status: "unsupported",
    });
  });

  it("reports a write that failed partway as uncertain", async () => {
    const macApps = bridge({
      prepare: async () => ({
        perform: async () => {
          throw new Error("helper crashed");
        },
      }),
    });
    const page = caller();
    const prepared = await macApps.prepare(page, { kind: "calendar", operation: {} });
    if (!("ticket" in prepared)) throw new Error("expected a ticket");
    expect(await macApps.perform(page, prepared.ticket)).toEqual({ status: "uncertain" });
  });
});

it("cannot spend a ticket after the window changes its page", async () => {
  const { handler, perform } = performs();
  const mac = bridge(handler);
  const page = caller();
  const prepared = await mac.prepare(page, { kind: "calendar", operation: {} });
  if (!("ticket" in prepared)) throw new Error("expected a ticket");
  expect(
    await mac.perform(
      { ...page, senderFrame: {} as NonNullable<IpcCaller["senderFrame"]> },
      prepared.ticket,
    ),
  ).toEqual({ status: "unavailable" });
  expect(perform).not.toHaveBeenCalled();
});

it("shows the complete note before offering Add and distinguishes focus loss from Cancel", async () => {
  const text = `${"Reading list ".repeat(40)}💬Final line`;
  const operation = { action: "create_note", input: { title: "Club", text } };
  const pages: Array<{ detail: string; action: string }> = [];
  const mac = createMacApps({
    handlers: { notes: createNotesHandler(async () => ({ ok: true, data: true })) },
    helper: vi.fn(),
    stillFromApp: () => true,
    report: vi.fn(),
    confirm: async (_, prompt) => {
      pages.push(prompt);
      return pages.length === 1 ? true : undefined;
    },
  });
  expect(await mac.prepare(caller(), { kind: "notes", operation })).toEqual({
    status: "unavailable",
  });
  expect(pages.map((p) => p.detail).join("")).toBe(`Club\n\n${text}`);
  expect(pages[0]?.detail.endsWith(" ")).toBe(true);
  expect(pages.map((p) => p.action)).toEqual(["Continue", "Add"]);
});

it("counts carried lines after wrapping a long confirmation at a space", () => {
  const text = `${"a".repeat(360)} ${"line\r\n".repeat(7)}${"b".repeat(120)}${"x\n".repeat(12)}end`;
  const pages = reviewPages(text);
  expect(pages.join("")).toBe(text);
  for (const page of pages) expect(page.split(/\r\n|[\r\n]/).length).toBeLessThanOrEqual(10);
});

it("uses the remaining request time to dismiss an unanswered sheet", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  try {
    const mac = createMacApps({
      handlers: { notes: createNotesHandler(async () => ({ ok: true, data: true })) },
      helper: vi.fn(),
      stillFromApp: () => true,
      report: vi.fn(),
      confirm: async (_, _prompt, signal) => {
        deadline.abort();
        return !signal.aborted;
      },
    });
    const result = await mac.prepare(caller(), {
      kind: "notes",
      remainingMs: 1234,
      operation: { action: "create_note", input: { title: "Club", text: "Meeting" } },
    });
    expect(timeout).toHaveBeenCalledWith(1234);
    expect(result).toEqual({ status: "unavailable" });
  } finally {
    timeout.mockRestore();
  }
});
