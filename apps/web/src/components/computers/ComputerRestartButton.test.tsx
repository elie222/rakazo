// @vitest-environment jsdom
import type { ComputerStatus } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../lib/query/query-root.test-support";
import { ComputerRestartButton } from "./ComputerRestartButton";

let host: HTMLDivElement;
let root: ReturnType<typeof createQueryRoot>;
let requests: Array<{ procedure: string; input: unknown }>;
let response: () => Promise<Response> | Response;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  requests = [];
  response = () => Response.json({ json: status("bot-1") });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request) => {
      const request = input;
      const procedure = new URL(request.url).pathname.slice("/rpc/".length);
      const { json: body } = await request.json();
      requests.push({ procedure, input: body });
      return response();
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createQueryRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.querySelectorAll("[data-slot='alert-dialog-portal']").forEach((node) => {
    node.remove();
  });
  vi.unstubAllGlobals();
});

const status = (botId: string, extra: Partial<ComputerStatus> = {}) =>
  ({
    botId,
    computerId: "computer-1",
    state: "running",
    canUpdate: true,
    busyBotName: null,
    ...extra,
  }) as ComputerStatus;

const render = (
  computer: ComputerStatus,
  {
    botId = "bot-1",
    onChanged = async () => {},
  }: { botId?: string; onChanged?: () => Promise<void> } = {},
) =>
  act(async () =>
    root.render(<ComputerRestartButton botId={botId} computer={computer} onChanged={onChanged} />),
  );

const buttons = () => [...document.querySelectorAll("button")];
const button = (label: string) => {
  const found = buttons().find((candidate) => candidate.textContent === label);
  if (!found) throw new Error(`No button named ${label}`);
  return found;
};
const labels = () => buttons().map((candidate) => candidate.textContent);
const click = (label: string) => act(async () => button(label).click());
const dialog = () => document.querySelector('[data-slot="alert-dialog-content"]');

it("offers Force restart for a running computer and restarts it once on confirm", async () => {
  const restarted = deferred<Response>();
  response = () => restarted.promise;
  const onChanged = vi.fn(async () => {});
  await render(status("bot-1"), { onChanged });
  expect(labels()).toEqual(["Force restart computer"]);
  await click("Force restart computer");
  await act(async () => {
    const confirm = button("Force restart");
    confirm.click();
    confirm.click();
  });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: { botId: "bot-1", expectedComputerId: "computer-1" },
  });
  expect((button("Restarting…") as HTMLButtonElement).disabled).toBe(true);
  expect((button("Cancel") as HTMLButtonElement).disabled).toBe(true);

  await act(async () => restarted.resolve(Response.json({ json: status("bot-1") })));
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(dialog()).toBeNull();
});

it("offers Force restart while the computer is booting", async () => {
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

it("hides the button when force restart is unavailable", async () => {
  await render(status("bot-1", { forceRestartUnavailable: true }));
  expect(labels()).toEqual([]);
});

it("dismisses the confirmation when force restart becomes unavailable", async () => {
  await render(status("bot-1"));
  await click("Force restart computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", { forceRestartUnavailable: true }));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual([]);
  await render(status("bot-1"));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual(["Force restart computer"]);
  expect(requests).toEqual([]);
});

it("dismisses the confirmation when another person takes control", async () => {
  await render(status("bot-1"));
  await click("Force restart computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", { controlledByOther: true }));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual([]);
  expect(requests).toEqual([]);
});

it("keeps the confirmation open with the reason when the restart fails", async () => {
  response = () =>
    Response.json(
      { json: { defined: true, code: "CONFLICT", status: 409, message: "Computer is busy" } },
      { status: 409 },
    );
  await render(status("bot-1"));
  await click("Force restart computer");
  await click("Force restart");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Computer is busy"),
  );
  expect(dialog()).not.toBeNull();
  expect((button("Force restart") as HTMLButtonElement).disabled).toBe(false);
});

it("guards a confirmation when the panel switches to another bot", async () => {
  await render(status("bot-1"));
  await click("Force restart computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-2", { computerId: "computer-2" }), { botId: "bot-2" });
  expect(dialog()).toBeNull();
  expect(requests).toEqual([]);

  await click("Force restart computer");
  await click("Force restart");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: { botId: "bot-2", expectedComputerId: "computer-2" },
  });
});

it("guards a confirmation when the bot's computer is replaced", async () => {
  await render(status("bot-1"));
  await click("Force restart computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", { computerId: "computer-2" }));
  expect(dialog()).toBeNull();
  expect(requests).toEqual([]);

  await click("Force restart computer");
  await click("Force restart");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: { botId: "bot-1", expectedComputerId: "computer-2" },
  });
});

it("keeps the confirmation through a status refresh of the same computer", async () => {
  await render(status("bot-1", { state: "error" }));
  await click("Force restart computer");
  await render(status("bot-1", { state: "booting" }));
  expect(dialog()).not.toBeNull();
  await click("Force restart");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: { botId: "bot-1", expectedComputerId: "computer-1" },
  });
});

it("does not open a clickable preview behind its confirmation", async () => {
  const onPreview = vi.fn();
  await act(async () =>
    root.render(
      // biome-ignore lint/a11y/noStaticElementInteractions: a test double for the clickable preview.
      // biome-ignore lint/a11y/useKeyWithClickEvents: a test double for the clickable preview.
      <div onClick={onPreview}>
        <ComputerRestartButton
          botId="bot-1"
          computer={status("bot-1")}
          onChanged={async () => {}}
        />
      </div>,
    ),
  );
  await click("Force restart computer");
  expect(onPreview).not.toHaveBeenCalled();
  expect(dialog()).not.toBeNull();
});
