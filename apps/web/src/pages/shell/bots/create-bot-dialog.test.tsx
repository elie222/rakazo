// @vitest-environment jsdom

import type { BotAvatarSet, Space } from "@rakazo/contracts";
import { BOT_COLORS } from "@rakazo/contracts";
import type { ExistingBotLook } from "@rakazo/core";
import { ORGANIC_AVATAR_LOOKS } from "@rakazo/core";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot as createReactRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spaceQueries } from "../../../lib/query/query";
import type { CreateBotDialogInput } from "./create-bot-dialog";

import { CreateBotDialog } from "./create-bot-dialog";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(
  onCreate: (input: CreateBotDialogInput) => Promise<void>,
  avatarSet: BotAvatarSet = "organic",
  spaces: Space[] = [],
  currentSpaceId: string | null = spaces[0]?.id ?? null,
  bots: readonly ExistingBotLook[] = [],
) {
  await act(async () => {
    root.render(
      <CreateBotDialog
        avatarSet={avatarSet}
        bots={bots}
        spaces={spaces}
        currentSpaceId={currentSpaceId}
        onCancel={() => undefined}
        onCreate={onCreate}
      />,
    );
  });
}

const twoSpaces = [
  { id: "space-a", name: "Alpha" },
  { id: "space-b", name: "Beta" },
] as Space[];

function button(name: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === name || element.textContent === name,
  );
  if (!found) throw new Error(`No button ${name}`);
  return found;
}

async function typeName(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[placeholder="Name your Bot"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
  });
}

describe("CreateBotDialog", () => {
  it("keeps a member from creating a bot in a Space where only its owner can", async () => {
    queryClient.setQueryData(spaceQueries(null, "space-b").spacePolicy.get.queryKey(), {
      model: null,
      membersCreateBots: false,
      allowedTools: null,
      meetingActions: [],
      canEdit: false,
    });
    await render(async () => undefined, "organic", twoSpaces, "space-b");
    await typeName("Scout");
    expect(button("Create").disabled).toBe(true);
  });

  it("creates only once the name is not blank", async () => {
    const onCreate = vi.fn(async () => undefined);
    await render(onCreate);
    expect(button("Create").disabled).toBe(true);
    await typeName("   ");
    expect(button("Create").disabled).toBe(true);
    await typeName("  Scout  ");
    expect(button("Create").disabled).toBe(false);
  });

  it("draws the account's set without offering another, and leaves the set to the server", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    await render(onCreate);
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    const family = Number(
      document.querySelector(".rakazo-organic-avatar")?.getAttribute("data-shape-family"),
    );
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ name: "Scout", avatarFamily: family });
    expect(onCreate.mock.lastCall?.[0]).not.toHaveProperty("avatarSet");
    expect(onCreate.mock.lastCall?.[0]).not.toHaveProperty("id");
  });

  it("sends the Rakazo preview id without an organic family", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    await render(onCreate, "rakazo");
    await typeName("Scout");
    await click(button("Create"));
    const input = onCreate.mock.lastCall![0];
    const preview = document.querySelector(".rakazo-logo-avatar")!;
    expect(input).toMatchObject({ name: "Scout" });
    expect(input).not.toHaveProperty("avatarFamily");
    expect(input.id).toMatch(/^c[a-z0-9]{24}$/);
    expect(input.color?.toUpperCase()).toBe(preview.getAttribute("data-color")?.toUpperCase());
  });

  it("preserves an explicitly chosen Rakazo colour through a failed create and retry", async () => {
    const onCreate = vi
      .fn(async (_input: CreateBotDialogInput) => undefined)
      .mockRejectedValueOnce(new Error("Try again"));
    await render(onCreate, "rakazo");
    await click(button("Color #00C972"));
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ color: "#00C972" });
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ color: "#00C972" });
  });

  it("holds the submitted look until creation fails and allows a new look on retry", async () => {
    const request = deferred<undefined>();
    const onCreate = vi
      .fn(async (_input: CreateBotDialogInput) => undefined)
      .mockImplementationOnce(() => request.promise);
    await render(onCreate, "organic", twoSpaces);
    await typeName("Scout");
    await click(button("Shape 2"));
    await click(button("Color #00C972"));
    await click(button("Create"));

    await click(button("wedge"));
    await click(button("Color #FF781C"));
    expect(button("Shape 2").getAttribute("aria-pressed")).toBe("true");
    expect(button("Color #00C972").getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector('input[placeholder="Name your Bot"]')?.matches(":disabled")).toBe(
      true,
    );
    await click(document.querySelector<HTMLElement>('[data-testid="create-bot-space"]')!);
    expect(document.querySelector('[role="option"]')).toBeNull();

    await act(async () => request.reject(new Error("Try again")));
    await click(button("wedge"));
    await click(button("Color #FF781C"));
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toEqual({ name: "Scout", color: "#FF781C::shape_1" });
  });

  it("sends the organic family the preview draws", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    await render(onCreate);
    await click(button("Shape 2"));
    await click(button("Color #00C972"));
    const preview = document.querySelector(".rakazo-organic-avatar");
    const family = Number(preview?.getAttribute("data-shape-family"));
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate).toHaveBeenCalledWith(
      {
        name: "Scout",
        color: "#00C972",
        avatarFamily: family,
      },
      expect.anything(),
    );
    expect(family).toBe(ORGANIC_AVATAR_LOOKS[1]);
  });

  it("sends a studio shape without an organic family", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    await render(onCreate);
    await click(button("Color #FF781C"));
    await click(button("wedge"));
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate).toHaveBeenCalledWith(
      {
        name: "Scout",
        color: "#FF781C::shape_1",
      },
      expect.anything(),
    );
  });

  it("hides the space selector when the account has one space", async () => {
    await render(async () => undefined, "organic", [twoSpaces[0]!]);
    expect(document.querySelector('[data-testid="create-bot-space"]')).toBeNull();
  });

  it("offers a space selector and creates in the current space by default", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    await render(onCreate, "organic", twoSpaces, "space-b");
    expect(document.querySelector('[data-testid="create-bot-space"]')?.textContent).toBe("Beta");
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).not.toHaveProperty("spaceId");
  });

  it("starts with a least-used color from the existing bots", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    const unused = BOT_COLORS.at(-1)!;
    const existing = BOT_COLORS.slice(0, -1).map((color, index) => ({
      id: `bot-${index}`,
      color,
    }));
    await render(onCreate, "organic", [], null, existing);
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ color: unused });
  });

  it("uses the selected space's bots when switching spaces before picking a look", async () => {
    const onCreate = vi.fn(async (_input: CreateBotDialogInput) => undefined);
    const unusedInBeta = BOT_COLORS[0]!;
    const spacesWithBots = [
      {
        id: "space-a",
        name: "Alpha",
        bots: [{ id: "a-1", color: unusedInBeta }],
      },
      {
        id: "space-b",
        name: "Beta",
        bots: BOT_COLORS.slice(1).map((color, index) => ({ id: `b-${index}`, color })),
      },
    ] as Space[];
    await render(onCreate, "organic", spacesWithBots, "space-a");
    await click(document.querySelector<HTMLElement>('[data-testid="create-bot-space"]')!);
    const betaOption = [...document.querySelectorAll('[role="option"]')].find(
      (element) => element.textContent === "Beta",
    ) as HTMLElement;
    await click(betaOption);
    await typeName("Scout");
    await click(button("Create"));
    expect(onCreate.mock.lastCall?.[0]).toMatchObject({ spaceId: "space-b", color: unusedInBeta });
  });

  it("shows the error and stays open when creating fails", async () => {
    await render(async () => {
      throw new Error("Bot limit reached");
    });
    await typeName("Scout");
    await click(button("Create"));
    expect(document.querySelector('[data-testid="create-bot-error"]')?.textContent).toBe(
      "Bot limit reached",
    );
    expect(document.querySelector('[data-testid="create-bot-dialog"]')).not.toBeNull();
  });
});

it("retains the preview identity and colour through rerenders and a retry", async () => {
  const onCreate = vi
    .fn(async (_input: CreateBotDialogInput) => undefined)
    .mockRejectedValueOnce(new Error("Try again"));
  await render(onCreate, "rakazo");
  const colour = document.querySelector(".rakazo-logo-avatar")!.getAttribute("data-color");
  await typeName("First name");
  await render(onCreate, "rakazo");
  expect(document.querySelector(".rakazo-logo-avatar")!.getAttribute("data-color")).toBe(colour);
  await click(button("Create"));
  const first = onCreate.mock.lastCall![0];
  await typeName("Retry name");
  await click(button("Create"));
  const second = onCreate.mock.lastCall![0];
  expect(first.id).toMatch(/^c[a-z0-9]{24}$/);
  expect(second.id).toBe(first.id);
  expect(second.color).toBe(first.color);
  expect(second.color?.toUpperCase()).toBe(colour?.toUpperCase());
});

let queryClient: QueryClient;

/** Saves need a query client; each root gets its own. */
function createRoot(container: Element) {
  const root = createReactRoot(container);
  queryClient = new QueryClient();
  return {
    render: (node: ReactNode) =>
      root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>),
    unmount: () => root.unmount(),
  };
}
