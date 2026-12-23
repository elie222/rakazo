import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacAppHandler } from "./mac-apps.js";
import { createMacApps, reviewPages } from "./mac-apps.js";
import { createNotesHandler } from "./notes.js";
import { verifyMacClaim } from "./verify-claim.js";

const caller = (sender = {} as WebContents) => ({ sender, senderFrame: null }) as IpcCaller;

function bridge(handler: MacAppHandler, stillFromApp = () => true) {
  return createMacApps({
    verifyClaim: async () => true,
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

  it("uses the verified start window when a claim crosses the preparation deadline", async () => {
    const page = caller();
    const { handler, perform } = performs();
    const mac = bridge(handler);
    vi.useFakeTimers();
    try {
      const prepared = await mac.prepare(page, {
        kind: "calendar",
        operation: {},
        remainingMs: 100,
      });
      if (!("ticket" in prepared)) throw new Error("expected a ticket");
      vi.advanceTimersByTime(150);
      expect(await mac.perform(page, prepared.ticket)).toEqual({ status: "ok", data: {} });
      expect(perform).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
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
    verifyClaim: async () => true,
    handlers: {
      notes: createNotesHandler(async () => ({
        ok: true,
        data: { accountId: "one", folderId: "books", accountName: "Personal", name: "Notes" },
      })),
    },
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
  expect(pages.map((p) => p.detail).join("")).toBe(`Notes\nPersonal\n\nClub\n\n${text}`);
  expect(pages[0]?.detail.endsWith(" ")).toBe(true);
  expect(pages.map((p) => p.action)).toEqual(["Continue", "Add"]);
});

it("refuses an indivisible character too long to review and keeps large characters intact", () => {
  const cluster = `a${"\u0301".repeat(499)}`;
  expect(reviewPages(`start ${cluster}\u0301`)).toEqual([]);
  const prefix = `${"a".repeat(360)} word`;
  expect(reviewPages(prefix + cluster)).toEqual([prefix, cluster]);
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
      verifyClaim: async () => true,
      handlers: {
        notes: createNotesHandler(async () => ({
          ok: true,
          data: { accountId: "one", folderId: "books", accountName: "Personal", name: "Notes" },
        })),
      },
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

it("requires the server to return the exact operation approved on the Mac", async () => {
  const request = {
    botId: "bot",
    id: "id",
    runId: "run",
    threadId: "thread",
    remainingMs: 5000,
    deviceKey: "mac-v1:00000000-0000-4000-8000-000000000000",
    operation: { action: "create_note", input: { title: "Club", text: "Meeting" } },
  };
  const verify = (json: unknown, pending = false, url = "https://app.example/chat") =>
    verifyMacClaim(
      url,
      request,
      pending ? undefined : "attempt",
      new AbortController().signal,
      async () => Response.json({ json }),
    );
  expect(await verify([request], true)).toBe(true);
  expect(await verify([request], true, "http://192.168.1.2/chat")).toBe(false);
  expect(await verify(request, false, "http://192.168.1.2/chat")).toBe(false);
  expect(await verify(request, false, "http://127.0.0.1/chat")).toBe(true);
  expect(await verify([{ ...request, id: "other" }], true)).toBe(false);
  expect(await verify(null)).toBe(false);
  expect(
    await verify({
      ...request,
      operation: { action: "create_note", input: { title: "Club", text: "Changed" } },
    }),
  ).toBe(false);
  expect(await verify({ ...request, remainingMs: 0 })).toBe(false);
  expect(await verify(request)).toBe(true);
});

it("does not look up a private item without a pending server request", async () => {
  const prepare = vi.fn();
  const mac = createMacApps({
    handlers: { notes: { prepare } },
    verifyClaim: async () => false,
    helper: vi.fn(),
    confirm: vi.fn(),
    stillFromApp: () => true,
    report: vi.fn(),
  });
  expect(
    await mac.prepare(caller(), {
      kind: "notes",
      operation: { action: "read_note", input: { noteId: "test" } },
    }),
  ).toEqual({ status: "unavailable" });
  expect(prepare).not.toHaveBeenCalled();
});

it.each(["denied", "chat closed"])(
  "stops before the helper starts during claim verification: %s",
  async (reason) => {
    const { handler, perform } = performs();
    const page = caller();
    const mac = createMacApps({
      handlers: { calendar: handler },
      verifyClaim: async (_page, _request, ticket) => {
        if (!ticket) return true;
        if (reason === "denied") return false;
        mac.cancel(page, ticket);
        return true;
      },
      helper: vi.fn(),
      confirm: vi.fn(),
      stillFromApp: () => true,
      report: vi.fn(),
    });
    const prepared = await mac.prepare(page, { kind: "calendar", operation: {} });
    if (!("ticket" in prepared)) throw new Error("expected a ticket");
    expect(await mac.perform(page, prepared.ticket)).toEqual({ status: "unavailable" });
    expect(perform).not.toHaveBeenCalled();
  },
);

it("dismisses the active sheet when its chat closes", async () => {
  const page = caller();
  const mac = createMacApps({
    handlers: {
      notes: createNotesHandler(async () => ({
        ok: true,
        data: { accountId: "one", folderId: "books", accountName: "Personal", name: "Notes" },
      })),
    },
    verifyClaim: async () => true,
    helper: vi.fn(),
    stillFromApp: () => true,
    report: vi.fn(),
    confirm: async (_, _prompt, signal) => {
      mac.cancel(caller(), "id");
      expect(signal.aborted).toBe(false);
      mac.cancel(page, "id");
      return true;
    },
  });
  expect(
    await mac.prepare(page, {
      kind: "notes",
      id: "id",
      operation: { action: "create_note", input: { title: "Club", text: "Meeting" } },
    }),
  ).toEqual({ status: "unavailable" });
});

it("keeps a combining mark with its space when wrapping a review page", () => {
  const detail = "a".repeat(360) + " \u0301" + "b".repeat(140);
  const pages = reviewPages(detail);
  expect(pages.join("")).toBe(detail);
  expect(pages[1]).not.toMatch(/^\p{Mark}/u);
});
