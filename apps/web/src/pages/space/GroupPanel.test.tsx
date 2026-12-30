// @vitest-environment ctrl-dom

import type { Bot, Group } from "@rakazo/contracts";
import type { Deferred } from "@rakazo/core/test-async";
import { deferred } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The alert dialog's Cancel closes it through onOpenChange, as Base UI does.
let dismissDialog: (() => void) | undefined;
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const { Checkbox } = await importOriginal<typeof UiWeb>();
  return {
    Checkbox,
    BotAvatar: () => <span />,
    Button: (props: ComponentProps<"button">) => <button {...props} />,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    AlertDialog: ({
      children,
      onOpenChange,
    }: {
      children: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) => {
      dismissDialog = () => onOpenChange(false);
      return <div role="alertdialog">{children}</div>;
    },
    AlertDialogAction: (props: ComponentProps<"button">) => <button {...props} />,
    AlertDialogCancel: (props: ComponentProps<"button">) => (
      <button {...props} onClick={() => dismissDialog?.()} />
    ),
    AlertDialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    AlertDialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    AlertDialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
    Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  };
});

import { GroupSettings } from "./GroupPanel";

const group: Group = {
  id: "group-1",
  spaceId: "space-1",
  name: "Review team",
  pinned: false,
  sectionId: null,
  archivedAt: null,
  members: [
    { botId: "bot-1", name: "Researcher", color: "blue" },
    { botId: "bot-2", name: "Writer", color: "green" },
  ],
  threadId: "thread-1",
  preview: "",
  unread: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
};

let container: HTMLDivElement;
let root: Root;

function fakeBot(id: string, name: string): Bot {
  return {
    id,
    spaceId: "space-1",
    name,
    title: "",
    description: "",
    instructions: "",
    color: "blue",
    notifyOnFinish: true,
    pinned: false,
    sectionId: null,
    archivedAt: null,
    unread: false,
    parentBotId: null,
    memoryScope: null,
    threadId: `thread-${id}`,
    preview: "",
    status: "idle",
    runErrorId: null,
    computerMode: "team",
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    voiceId: null,
    autoSpeak: false,
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    teamChatAmbientEnabled: false,
    teamChatRules: "",
    disabledBuiltinTools: [],
    webhookConfigured: false,
    fleetManagement: false,
    replyMode: "chat",
    conversationMode: "shared",
    spawnKey: null,
  };
}

const bots = [
  fakeBot("bot-1", "Researcher"),
  fakeBot("bot-2", "Writer"),
  fakeBot("bot-3", "Runner"),
];

async function render(
  options: {
    onSave?: ComponentProps<typeof GroupSettings>["onSave"];
    group?: Group;
    onRemove?: () => Promise<void>;
    covered?: boolean;
    instance?: string;
    bots?: ComponentProps<typeof GroupSettings>["bots"];
    onOpenBot?: (botId: string) => void;
  } = {},
) {
  const onRemove = vi.fn(options.onRemove ?? (async () => undefined));
  const onClose = vi.fn();
  await act(async () => {
    root.render(
      <GroupSettings
        key={options.instance}
        group={options.group ?? group}
        bots={options.bots ?? bots}
        onSave={options.onSave ?? (async () => undefined)}
        onRemove={onRemove}
        onClose={onClose}
        onOpenBot={options.onOpenBot}
        covered={options.covered}
      />,
    );
  });
  return { onRemove, onClose };
}

function button(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent === name,
  );
  if (!found) throw new Error(`Missing ${name} button`);
  return found;
}

async function click(name: string) {
  await act(async () => {
    button(name).click();
    await Promise.resolve();
  });
}

async function pressEscape(composition: KeyboardEventInit = {}) {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true, ...composition }),
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("GroupSettings", () => {
  it("does not undo a refreshed rename when only surrounding spaces changed", async () => {
    const onSave = vi.fn(async () => undefined);
    await render({ onSave });
    const name = container.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        name,
        `${group.name} `,
      );
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render({ onSave, group: { ...group, unread: true } });
    expect(name.value).toBe(`${group.name} `);
    await render({ onSave, group: { ...group, name: "Updated team" } });
    await click("Save");
    expect(onSave).toHaveBeenCalledWith({ name: undefined, botIds: undefined });
  });

  it("follows a refreshed group in fields not edited and keeps the ones that were", async () => {
    const onSave = vi.fn(async () => undefined);
    await render({ onSave });
    const name = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        name,
        "My edit",
      );
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const refreshed = {
      ...group,
      name: "Renamed elsewhere",
      members: [...group.members, { botId: "bot-3", name: "Runner", color: "blue" }],
    };
    await render({ onSave, group: refreshed });
    expect(container.querySelector<HTMLInputElement>("input")!.value).toBe("My edit");
    expect(button("Show all").getAttribute("aria-expanded")).toBe("false");
    const selectedRunner = container.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="Remove Runner from the group"]',
    );
    expect(selectedRunner?.getAttribute("aria-checked")).toBe("true");
    await act(async () => selectedRunner!.click());
    const uncheckedRunner = container.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="Add Runner to the group"]',
    );
    expect(uncheckedRunner?.getAttribute("aria-checked")).toBe("false");
    await act(async () => uncheckedRunner!.click());
    await click("Save");
    expect(onSave).toHaveBeenCalledWith({ name: "My edit", botIds: undefined });
  });

  it("closes from the header button", async () => {
    const { onClose } = await render();
    await click("Close panel");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes on Escape", async () => {
    const { onClose } = await render();
    await pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("leaves Escape to an input method that is composing", async () => {
    const { onClose } = await render();
    await pressEscape({ isComposing: true });
    await pressEscape({ keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("leaves Escape to an overlay on top of the panel", async () => {
    const { onClose } = await render({ covered: true });
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("locks the submitted draft until a failed save can be edited again", async () => {
    const pending = deferred();
    await render({ onSave: () => pending.promise });
    await click("Save");
    const name = container.querySelector("input")!;
    const member = container.querySelector<HTMLElement>('[role="checkbox"]')!;
    await act(async () => member.click());
    expect(member.getAttribute("aria-checked")).toBe("true");
    expect(name.disabled).toBe(true);
    await act(async () => pending.reject(new Error("Try again")));
    expect(name.disabled).toBe(false);
    await act(async () => member.click());
    expect(member.getAttribute("aria-checked")).toBe("false");
  });

  it("stays open until a save in flight finishes, then closes", async () => {
    let finishSave!: Deferred;
    const { onClose } = await render({
      onSave: () => {
        finishSave = deferred();
        return finishSave.promise;
      },
    });
    await click("Save");
    expect(button("Close panel").disabled).toBe(true);
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finishSave.resolve());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("stays open with the error when the save fails", async () => {
    const { onClose } = await render({
      onSave: async () => {
        throw new Error("Name is taken");
      },
    });
    await click("Save");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Name is taken");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not close the panel of a chat opened while the save was in flight", async () => {
    let finishSave!: Deferred;
    const first = await render({
      onSave: () => {
        finishSave = deferred();
        return finishSave.promise;
      },
    });
    await click("Save");
    const second = await render({ instance: "another chat" });
    await act(async () => finishSave.resolve());
    expect(first.onClose).not.toHaveBeenCalled();
    expect(second.onClose).not.toHaveBeenCalled();
  });

  it("asks before deleting the group", async () => {
    const { onRemove } = await render();
    await click("Delete group");
    expect(onRemove).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Delete Review team?",
    );
    await click("Delete");
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("keeps the group and the panel when the confirmation is dismissed", async () => {
    const { onRemove, onClose } = await render();
    await click("Delete group");
    await pressEscape();
    expect(onClose).not.toHaveBeenCalled();
    await click("Cancel");
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    expect(onRemove).not.toHaveBeenCalled();
  });

  const rowNames = () =>
    [...container.querySelectorAll('[role="checkbox"]')].map((el) => el.parentElement?.textContent);

  it("guards a roster replacement against intervening changes", async () => {
    const onSave = vi.fn(async () => undefined);
    await render({ onSave });
    await click("Show all");
    await act(async () => {
      container.querySelector<HTMLElement>('[role="checkbox"][aria-label^="Add Runner"]')!.click();
    });
    await click("Save");
    expect(onSave).toHaveBeenCalledWith({
      botIds: ["bot-1", "bot-2", "bot-3"],
      expectedBotIds: ["bot-1", "bot-2"],
    });
  });

  it("shows only group members until Show all expands the roster", async () => {
    await render();
    expect(rowNames()).toEqual(["Researcher", "Writer"]);
    await click("Show all");
    expect(rowNames()).toEqual(["Researcher", "Writer", "Runner"]);
    await click("Show selected");
    expect(rowNames()).toEqual(["Researcher", "Writer"]);
  });

  it("filters the expanded roster by name", async () => {
    await render();
    await click("Show all");
    const filter = container.querySelector('input[aria-label="Filter bots"]');
    expect(filter).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, "  WRIT ");
      filter!.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(rowNames()).toEqual(["Writer"]);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(filter, "zzz");
      filter!.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("No bots match");
    await click("Show selected");
    expect(rowNames()).toEqual(["Researcher", "Writer"]);
    expect(container.querySelector('input[aria-label="Filter bots"]')).toBeNull();
  });

  it("opens the bot profile from the name and keeps unchecked members listed", async () => {
    const onOpenBot = vi.fn();
    await render({ onOpenBot });
    await act(async () => {
      [...container.querySelectorAll("button")]
        .find((el) => el.textContent === "Researcher")!
        .click();
      await Promise.resolve();
    });
    expect(onOpenBot).toHaveBeenCalledWith("bot-1");
    await act(async () => {
      container
        .querySelector<HTMLElement>('[role="checkbox"][aria-label^="Remove Researcher"]')!
        .click();
      await Promise.resolve();
    });
    expect(rowNames()).toEqual(["Researcher", "Writer"]);
    const unchecked = container.querySelector<HTMLElement>(
      '[role="checkbox"][aria-label="Add Researcher to the group"]',
    );
    expect(unchecked?.getAttribute("aria-checked")).toBe("false");
    await act(async () => unchecked!.click());
    expect(
      container
        .querySelector('[role="checkbox"][aria-label="Remove Researcher from the group"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
  });
});
