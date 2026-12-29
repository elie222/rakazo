// @vitest-environment ctrl-dom
import { i18n } from "@lingui/core";
import type { Bot } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
  restoreInstructions: vi.fn(),
  update: vi.fn(),
  get: vi.fn(),
  list: vi.fn(),
}));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = { bots: api };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

import { useSpaceQueries } from "../../../lib/query/query";
import { InstructionSettings } from "./instruction-settings";

const detail = {
  id: "fixture",
  instructions: "Current",
  instructionHistory: [
    {
      id: "version",
      instructions: "Earlier",
      createdAt: "2026-10-01T00:00:00Z",
      reason: "Manual edit",
    },
  ],
} as Bot;

const { instructionHistory: _history, ...bot } = detail;

/** Another screen that lists the space's bots. */
function Roster() {
  useQuery(useSpaceQueries().bots.list.queryOptions());
  return null;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "en", messages: {} });
  for (const call of Object.values(api)) call.mockReset();
  api.list.mockResolvedValue([bot]);
  api.get.mockResolvedValue(detail);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <Roster />
        <InstructionSettings bot={bot} />
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const field = () => host.querySelector("textarea")!;
async function edit(value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
      field(),
      value,
    );
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const leave = () =>
  act(async () => field().dispatchEvent(new FocusEvent("focusout", { bubbles: true })));

it("loads history through the single-bot read and restores with the current baseline", async () => {
  expect(api.get).toHaveBeenCalledExactlyOnceWith({ botId: bot.id }, expect.anything());
  api.restoreInstructions.mockResolvedValue({ ...detail, instructions: "Earlier" });
  expect(document.body.textContent).not.toContain("Manual edit");
  const trigger = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Instruction history"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => trigger.click());
  const version = [...document.body.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Manual edit"),
  )!;
  await act(async () => version.click());
  expect(document.body.querySelector("pre")?.textContent).toBe("Earlier");
  await act(async () =>
    [...document.body.querySelectorAll("button")]
      .find((button) => button.textContent === "Restore")!
      .click(),
  );
  expect(api.restoreInstructions).toHaveBeenCalledWith({
    botId: "fixture",
    versionId: "version",
    expectedInstructions: "Current",
  });
  expect(host.querySelector("textarea")?.value).toBe("Earlier");
});

it("names the history dialog after its trigger", async () => {
  const trigger = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Instruction history"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => trigger.click());
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.getAttribute("aria-label")).toBe("Instruction history");
});

it("dates the history in the app language, not the system one", async () => {
  i18n.loadAndActivate({ locale: "fr", messages: {} });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <InstructionSettings bot={{ ...bot }} />
      </QueryClientProvider>,
    ),
  );
  const trigger = await vi.waitFor(() => {
    const button = host.querySelector<HTMLButtonElement>('[aria-label="Instruction history"]');
    expect(button).not.toBeNull();
    return button!;
  });
  await act(async () => trigger.click());
  const created = new Date("2026-10-01T00:00:00Z");
  expect(document.body.textContent).toContain(created.toLocaleString("fr"));
  expect(created.toLocaleString("fr")).not.toBe(created.toLocaleString("en"));
});

it("holds the field while an edit saves, then reads the bots again", async () => {
  const saving = deferred<Bot>();
  api.update.mockReturnValue(saving.promise);
  await edit("Edited");
  await leave();
  expect(api.update.mock.calls).toEqual([
    [{ botId: "fixture", instructions: "Edited", expectedInstructions: "Current" }],
  ]);
  expect(field().disabled).toBe(true);

  await act(async () => saving.resolve({ ...bot, instructions: "Edited" }));
  await vi.waitFor(() => expect(field().disabled).toBe(false));
  expect(api.list).toHaveBeenCalledTimes(2);
  expect(field().value).toBe("Edited");
});

it("says why an edit was not saved, keeps it and offers the field again", async () => {
  api.update.mockRejectedValue(new TypeError("Failed to fetch"));
  await edit("Edited");
  await leave();
  await vi.waitFor(() => expect(host.textContent).toContain("Could not reach the server"));
  expect(field().disabled).toBe(false);
  expect(field().value).toBe("Edited");
  expect(api.list).toHaveBeenCalledTimes(1);
});

it("uses the refreshed baseline when another edit already saved the draft", async () => {
  const client = new QueryClient();
  const show = (updatedAt: string) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <InstructionSettings key={bot.id} bot={{ ...bot, instructions: "", updatedAt }} />
        </QueryClientProvider>,
      );
    });
  api.get.mockResolvedValue({ ...detail, instructionHistory: [] });
  await show("2026-10-01T00:00:00Z");
  await vi.waitFor(() => expect(field().value).toBe("Current"));
  await edit("B");
  api.get.mockResolvedValue({ ...detail, instructions: "B" });
  await show("2026-10-02T00:00:00Z");
  await vi.waitFor(() =>
    expect(host.querySelector('[aria-label="Instruction history"]')).not.toBeNull(),
  );
  await leave();
  expect(api.update).not.toHaveBeenCalled();

  api.update.mockResolvedValue({ ...detail, instructions: "C" });
  await edit("C");
  await leave();
  expect(api.update).toHaveBeenCalledExactlyOnceWith({
    botId: bot.id,
    instructions: "C",
    expectedInstructions: "B",
  });
});
