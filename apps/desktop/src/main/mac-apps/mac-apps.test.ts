import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacAppHandler } from "./mac-apps.js";
import { createMacApps } from "./mac-apps.js";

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
