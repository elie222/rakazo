// @vitest-environment jsdom
import type { ComputerStatus } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import type { ComponentProps } from "react";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import { ComputerRestartButton } from "./ComputerRestartButton";

vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button {...props} />,
}));
vi.mock("../ConfirmDialog", () => ({
  ConfirmDialog: (props: {
    open: boolean;
    error: string | null;
    confirmDisabled: boolean;
    onConfirm: () => void;
  }) =>
    props.open ? (
      <div data-testid="confirm">
        {props.error ? <p role="alert">{props.error}</p> : null}
        <button type="button" disabled={props.confirmDisabled} onClick={props.onConfirm}>
          Confirm
        </button>
      </div>
    ) : null,
}));
const computer = vi.hoisted(() => ({ restart: vi.fn() }));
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

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  computer.restart.mockReset();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

const status = (botId: string, extra: Partial<ComputerStatus> = {}) =>
  ({
    botId,
    computerId: "computer-1",
    state: "running",
    canUpdate: true,
    busyBotName: null,
    ...extra,
  }) as ComputerStatus;
const render = (value: ComputerStatus, onChanged: () => Promise<void> = async () => {}) =>
  act(() =>
    root.render(<ComputerRestartButton botId="bot-1" computer={value} onChanged={onChanged} />),
  );
const labels = () => [...host.querySelectorAll("button")].map((button) => button.textContent);
const click = (label: string) =>
  act(async () =>
    [...host.querySelectorAll("button")].find((button) => button.textContent === label)?.click(),
  );

it("offers Restart for a running computer and restarts it on confirm", async () => {
  const restarted = deferred<ComputerStatus>();
  computer.restart.mockReturnValueOnce(restarted.promise);
  const onChanged = vi.fn(async () => {});
  await render(status("bot-1"), onChanged);
  expect(labels()).toEqual(["Force restart computer"]);
  await click("Force restart computer");
  await act(async () => {
    const confirm = [...host.querySelectorAll("button")].find((b) => b.textContent === "Confirm");
    confirm?.click();
    confirm?.click();
  });
  expect(computer.restart).toHaveBeenCalledExactlyOnceWith({
    botId: "bot-1",
    expectedComputerId: "computer-1",
  });
  expect(host.querySelector<HTMLButtonElement>("button")?.disabled).toBe(true);

  await act(async () => restarted.resolve(status("bot-1")));
  expect(onChanged).toHaveBeenCalledOnce();
  expect(host.querySelector('[data-testid="confirm"]')).toBeNull();
});

it("offers Restart while the computer is booting", async () => {
  await render(status("bot-1", { state: "booting" }));
  expect(labels()).toEqual(["Force restart computer"]);
});

it("hides the button when the shared status belongs to another bot's computer", async () => {
  await render(status("bot-peer"));
  expect(labels()).toEqual([]);
});

it("hides the button while another person controls the computer", async () => {
  await render(status("bot-1", { controlledByOther: true }));
  expect(labels()).toEqual([]);
});

it("keeps the confirmation open with the reason when the restart fails", async () => {
  computer.restart.mockRejectedValueOnce(new Error("Computer is busy"));
  await render(status("bot-1"));
  await click("Force restart computer");
  await click("Confirm");
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("Computer is busy");
  expect(host.querySelector<HTMLButtonElement>('[data-testid="confirm"] button')?.disabled).toBe(
    false,
  );
});
