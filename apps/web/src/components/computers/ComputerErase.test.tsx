// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import { ComputerErase } from "./ComputerErase";

const computer = vi.hoisted(() => ({
  status: vi.fn(),
  erase: vi.fn(),
  homeVersions: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const rpc = { computer };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => null,
    SPACE_SELECTED_EVENT: "space-selected",
  };
});

const status = { computerId: "computer-1", canErase: true };
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  i18n.activate("en");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host, new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  computer.status.mockReset().mockResolvedValue(status);
  computer.erase.mockReset().mockResolvedValue(status);
});
afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
});

const dialog = () => document.querySelector('[role="alertdialog"]');
const click = (label: string, within: ParentNode = document) =>
  act(async () =>
    [...within.querySelectorAll("button")].find((button) => button.textContent === label)?.click(),
  );
const open = async () => {
  await act(async () => root.render(<ComputerErase botId="bot-1" />));
  await vi.waitFor(() => expect(host.querySelector("button")).not.toBeNull());
  await click("Erase computer", host);
  await vi.waitFor(() => expect(dialog()).not.toBeNull());
};

it("offers nothing to someone who may not erase the computer", async () => {
  computer.status.mockResolvedValue({ ...status, canErase: false });
  await act(async () => root.render(<ComputerErase botId="bot-1" />));
  await vi.waitFor(() => expect(computer.status).toHaveBeenCalled());
  expect(host.textContent).toBe("");
});

it("starts on Cancel", async () => {
  await open();
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
  await click("Cancel", dialog()!);
  expect(computer.erase).not.toHaveBeenCalled();
});

it("keeps the dialog open with the failure, then erases when pressed again", async () => {
  computer.erase.mockRejectedValueOnce(new Error("provider refused"));
  await open();
  await click("Erase", dialog()!);
  await vi.waitFor(() =>
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("provider refused"),
  );

  await click("Erase", dialog()!);
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(computer.erase).toHaveBeenCalledTimes(2);
  expect(computer.erase).toHaveBeenLastCalledWith({
    botId: "bot-1",
    expectedComputerId: "computer-1",
  });
});

it("erases the bot's current computer after a switch", async () => {
  const current = { ...status, computerId: "computer-2" };
  computer.status.mockResolvedValueOnce(status).mockResolvedValue(current);
  computer.erase.mockImplementation(async ({ expectedComputerId }) => {
    if (expectedComputerId !== "computer-2") throw new Error("The computer changed");
    return current;
  });
  await open();
  await vi.waitFor(async () => {
    await click("Erase", dialog()!);
    expect(computer.erase).toHaveBeenLastCalledWith({
      botId: "bot-1",
      expectedComputerId: "computer-2",
    });
  });
  await vi.waitFor(() => expect(dialog()).toBeNull());
});
