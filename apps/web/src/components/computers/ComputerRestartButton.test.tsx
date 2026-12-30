// @vitest-environment ctrl-dom
import type { ComputerStatus } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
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
  vi.restoreAllMocks();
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
    variant,
    allowRestart,
  }: {
    botId?: string;
    onChanged?: () => Promise<void>;
    variant?: "button" | "menu";
    allowRestart?: boolean;
  } = {},
) =>
  act(async () =>
    root.render(
      <ComputerRestartButton
        botId={botId}
        computer={computer}
        onChanged={onChanged}
        variant={variant}
        allowRestart={allowRestart}
      />,
    ),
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
const actionsTrigger = () =>
  document.querySelector<HTMLButtonElement>('button[aria-label="Computer actions"]');
const menuItem = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (item) => item.textContent?.trim() === label,
  );
const openActions = () =>
  act(async () => {
    const trigger = actionsTrigger();
    if (!trigger) throw new Error("No Computer actions trigger");
    trigger.click();
  });
const chooseAction = (label: string) =>
  act(async () => {
    const item = menuItem(label);
    if (!item) throw new Error(`No menuitem named ${label}`);
    item.click();
  });
const openConfirmation = async (variant?: "button" | "menu") => {
  if (variant === "menu") {
    await openActions();
    await chooseAction("Force restart computer");
  } else {
    await click("Force restart computer");
  }
};

it.each([
  { control: "button", variant: undefined },
  { control: "actions menu", variant: "menu" as const },
])("restarts the computer once from the $control after confirmation", async ({ variant }) => {
  const restarted = deferred<Response>();
  response = () => restarted.promise;
  const onChanged = vi.fn(async () => {});
  await render(status("bot-1"), { onChanged, variant });
  if (variant === "menu") {
    expect(actionsTrigger()).not.toBeNull();
    expect(labels()).not.toContain("Force restart computer");
  } else {
    expect(labels()).toEqual(["Force restart computer"]);
  }
  await openConfirmation(variant);
  expect(dialog()).not.toBeNull();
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

it("reports a failed refresh without asking to restart again", async () => {
  const toastError = vi.spyOn(toast, "error").mockReturnValue("");
  const onChanged = vi.fn(async () => {
    throw new Error("refresh failed");
  });
  await render(status("bot-1"), { onChanged });
  await openConfirmation();
  await click("Force restart");
  await vi.waitFor(() => expect(toastError).toHaveBeenCalledOnce());
  expect(requests.map(({ procedure }) => procedure)).toEqual(["computer/restart"]);
  expect(onChanged).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
  expect(toastError.mock.calls[0]?.[0]).toMatch(/restarted.*screen.*refresh/i);
});

it("opens the confirmation from the actions menu without restarting until confirmed", async () => {
  const onChanged = vi.fn(async () => {});
  await render(status("bot-1"), { onChanged, variant: "menu" });
  expect(actionsTrigger()).not.toBeNull();
  expect(labels()).not.toContain("Force restart computer");
  await openActions();
  expect(requests).toEqual([]);
  expect(dialog()).toBeNull();
  await chooseAction("Force restart computer");
  expect(dialog()).not.toBeNull();
  expect(dialog()?.textContent).toContain("Force restart computer?");
  expect(requests).toEqual([]);
  expect(onChanged).not.toHaveBeenCalled();
  await click("Cancel");
  expect(dialog()).toBeNull();
  expect(requests).toEqual([]);
  expect(onChanged).not.toHaveBeenCalled();
});

it("hides the actions menu when restart is unavailable or someone else has the computer", async () => {
  await render(status("bot-1"), { variant: "menu" });
  expect(actionsTrigger()).not.toBeNull();
  await render(status("bot-1", { forceRestartUnavailable: true }), { variant: "menu" });
  expect(actionsTrigger()).toBeNull();
  await render(status("bot-1", { controlledByOther: true }), { variant: "menu" });
  expect(actionsTrigger()).toBeNull();
  await render(status("bot-peer"), { variant: "menu" });
  expect(actionsTrigger()).toBeNull();
  expect(requests).toEqual([]);
});

it.each([
  { control: "button", variant: undefined },
  { control: "actions menu", variant: "menu" as const },
])(
  "does not offer force restart on a status without a computer id from the $control",
  async ({ variant }) => {
    await render(status("bot-1", { computerId: undefined }), { variant });
    expect(labels()).toEqual([]);
    expect(actionsTrigger()).toBeNull();
    expect(dialog()).toBeNull();
    expect(requests).toEqual([]);
  },
);

it("offers Force restart while the computer is booting", async () => {
  await render(status("bot-1", { state: "booting" }));
  expect(labels()).toEqual(["Force restart computer"]);
});

it.each([
  { reason: "the shared status belongs to another bot's computer", computer: status("bot-peer") },
  {
    reason: "another person controls the computer",
    computer: status("bot-1", { controlledByOther: true }),
  },
  {
    reason: "force restart is unavailable",
    computer: status("bot-1", { forceRestartUnavailable: true }),
  },
])("hides the button when $reason", async ({ computer }) => {
  await render(computer);
  expect(labels()).toEqual([]);
});

it.each([
  { reason: "force restart becomes unavailable", change: { forceRestartUnavailable: true } },
  { reason: "another person takes control", change: { controlledByOther: true } },
  { reason: "the computer id disappears", change: { computerId: undefined } },
])("dismisses the confirmation when $reason", async ({ change }) => {
  await render(status("bot-1"));
  await openConfirmation();
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", change));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual([]);
  await render(status("bot-1"));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual(["Force restart computer"]);
  expect(requests).toEqual([]);
});

it("keeps a held restart and does not reopen its confirmation when eligibility returns", async () => {
  const restarted = deferred<Response>();
  response = () => restarted.promise;
  const onChanged = vi.fn(async () => {});
  await render(status("bot-1"), { onChanged });
  await openConfirmation();
  await click("Force restart");
  await vi.waitFor(() => expect(requests).toHaveLength(1));

  await render(status("bot-1", { forceRestartUnavailable: true }));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual([]);

  await render(status("bot-1"));
  expect(dialog()).toBeNull();
  expect(labels()).toEqual(["Force restart computer"]);
  expect((button("Force restart computer") as HTMLButtonElement).disabled).toBe(true);
  expect(requests).toHaveLength(1);

  await act(async () => restarted.resolve(Response.json({ json: status("bot-1") })));
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  await vi.waitFor(() =>
    expect((button("Force restart computer") as HTMLButtonElement).disabled).toBe(false),
  );
  expect(dialog()).toBeNull();
  expect(requests).toHaveLength(1);
});

it("keeps the confirmation open with the reason when the restart fails", async () => {
  response = () =>
    Response.json(
      { json: { defined: true, code: "CONFLICT", status: 409, message: "Computer is busy" } },
      { status: 409 },
    );
  await render(status("bot-1"));
  await openConfirmation();
  await click("Force restart");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Computer is busy"),
  );
  expect(dialog()).not.toBeNull();
  expect((button("Force restart") as HTMLButtonElement).disabled).toBe(false);
});

it.each([
  {
    reason: "the panel switches to another bot",
    next: {
      computer: status("bot-2", { computerId: "computer-2" }),
      botId: "bot-2",
      input: { botId: "bot-2", expectedComputerId: "computer-2" },
    },
  },
  {
    reason: "the bot's computer is replaced",
    next: {
      computer: status("bot-1", { computerId: "computer-2" }),
      botId: "bot-1",
      input: { botId: "bot-1", expectedComputerId: "computer-2" },
    },
  },
])("guards a confirmation when $reason", async ({ next }) => {
  await render(status("bot-1"));
  await openConfirmation();
  expect(dialog()).not.toBeNull();
  await render(next.computer, { botId: next.botId });
  expect(dialog()).toBeNull();
  expect(requests).toEqual([]);

  await openConfirmation();
  await click("Force restart");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/restart",
    input: next.input,
  });
});

it("keeps the confirmation through a status refresh of the same computer", async () => {
  await render(status("bot-1", { state: "error" }));
  await openConfirmation();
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
  await openConfirmation();
  expect(onPreview).not.toHaveBeenCalled();
  expect(dialog()).not.toBeNull();
});

it("erases the computer from the actions menu after confirmation", async () => {
  const erased = deferred<Response>();
  response = () => erased.promise;
  const onChanged = vi.fn(async () => {});
  const toastSuccess = vi.spyOn(toast, "success").mockReturnValue("");
  await render(status("bot-1", { canErase: true }), { onChanged, variant: "menu" });
  await openActions();
  expect(menuItem("Force restart computer")).toBeDefined();
  expect(menuItem("Erase computer")).toBeDefined();
  await chooseAction("Erase computer");
  expect(dialog()).not.toBeNull();
  expect(dialog()?.textContent).toContain("Erase computer?");
  await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Cancel"));
  expect(requests).toEqual([]);

  await click("Erase");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect(requests[0]).toEqual({
    procedure: "computer/erase",
    input: { botId: "bot-1", expectedComputerId: "computer-1" },
  });
  expect((button("Erasing…") as HTMLButtonElement).disabled).toBe(true);
  expect((button("Cancel") as HTMLButtonElement).disabled).toBe(true);

  await act(async () =>
    erased.resolve(Response.json({ json: status("bot-1", { canErase: true }) })),
  );
  await vi.waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
  expect(toastSuccess).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});

it("offers only Erase computer in the menu when restart is disabled", async () => {
  await render(status("bot-1", { state: "stopped", canErase: true }), {
    variant: "menu",
    allowRestart: false,
  });
  await openActions();
  expect(menuItem("Force restart computer")).toBeUndefined();
  expect(menuItem("Erase computer")).toBeDefined();

  await render(status("bot-1", { state: "stopped", canErase: false }), {
    variant: "menu",
    allowRestart: false,
  });
  expect(actionsTrigger()).toBeNull();
});

it("keeps the erase confirmation open with the failure, then erases when pressed again", async () => {
  let attempt = 0;
  response = () => {
    attempt += 1;
    if (attempt === 1)
      return Response.json(
        { json: { defined: true, code: "CONFLICT", status: 409, message: "Computer is busy" } },
        { status: 409 },
      );
    return Response.json({ json: status("bot-1", { canErase: true }) });
  };
  await render(status("bot-1", { canErase: true }), { variant: "menu" });
  await openActions();
  await chooseAction("Erase computer");
  await click("Erase");
  await vi.waitFor(() =>
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Computer is busy"),
  );
  expect(dialog()).not.toBeNull();

  await click("Erase");
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(requests).toHaveLength(2);
});

it("dismisses the erase confirmation when the computer changes or erase becomes unavailable", async () => {
  await render(status("bot-1", { canErase: true }), { variant: "menu" });
  await openActions();
  await chooseAction("Erase computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", { computerId: "computer-2", canErase: true }), { variant: "menu" });
  expect(dialog()).toBeNull();

  await openActions();
  await chooseAction("Erase computer");
  expect(dialog()).not.toBeNull();
  await render(status("bot-1", { computerId: "computer-2", canErase: false }), { variant: "menu" });
  expect(dialog()).toBeNull();
  expect(requests).toEqual([]);
});
