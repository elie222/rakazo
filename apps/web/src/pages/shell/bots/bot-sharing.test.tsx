// @vitest-environment jsdom

import type { Bot, BotSharing } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type * as UiWeb from "@rakazo/ui-web";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot } from "../../../lib/query/query-root.test-support";

const { sharing, setSharing, listMembers, toastError } = vi.hoisted(() => ({
  sharing: vi.fn(),
  setSharing: vi.fn(),
  listMembers: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    bootstrap: vi.fn(),
    bots: { sharing, setSharing },
    spaces: { members: { list: listMembers } },
  };
  return {
    rpc,
    rpcForSpace: () => rpc,
    createSpaceRpc: () => rpc,
    selectedSpaceId: () => "space-1",
  };
});

vi.mock("../../../lib/platform/monitoring", () => ({
  reportClientError: vi.fn(),
}));

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return {
    useLingui: () => ({ t }),
    Trans: ({ children }: { children: ReactNode }) => children,
    Plural: ({ value, one, other }: { value: number; one: string; other: string }) =>
      (value === 1 ? one : other).replace("#", String(value)),
  };
});

vi.mock("@rakazo/ui-web", async (importOriginal) => ({
  ...(await importOriginal<typeof UiWeb>()),
  toast: { error: toastError },
}));

import { BotSharingSection } from "./bot-sharing";

const sampleBot = { id: "bot-1", name: "Scout", computerMode: "shared" } as unknown as Bot;

let mounted: { container: HTMLDivElement; unmount: () => void } | null = null;

async function renderSection(props?: Partial<ComponentProps<typeof BotSharingSection>>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createQueryRoot(container);
  mounted = { container, unmount: root.unmount };
  await act(async () => {
    root.render(<BotSharingSection bot={sampleBot} {...props} />);
    await flush();
  });
}

function button(name: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No ${name} button`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await flush();
  });
}

describe("BotSharingSection", () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    sharing.mockResolvedValue({
      mode: "space",
      memberIds: [],
      memberCount: 0,
      alwaysIds: ["user-creator", "user-owner"],
      canManage: true,
      ownComputer: false,
    } satisfies BotSharing);
    listMembers.mockResolvedValue({
      members: [
        { userId: "user-owner", name: "Ada Owner", email: "ada@rakazo.test", role: "owner" },
        { userId: "user-creator", name: "Creator", email: "creator@rakazo.test", role: "member" },
        { userId: "user-bob", name: "Bob", email: "bob@rakazo.test", role: "member" },
      ],
    });
    setSharing.mockResolvedValue({
      mode: "selected",
      memberIds: ["user-bob"],
      memberCount: 1,
      alwaysIds: ["user-creator", "user-owner"],
      canManage: true,
      ownComputer: false,
    } satisfies BotSharing);
  });

  afterEach(() => {
    if (!mounted) return;
    act(() => mounted?.unmount());
    mounted.container.remove();
    mounted = null;
  });

  it("shows read-only summary with no Change button for non-managers", async () => {
    sharing.mockResolvedValueOnce({
      mode: "selected",
      memberIds: [],
      memberCount: 2,
      alwaysIds: ["user-creator", "user-owner"],
      canManage: false,
      ownComputer: false,
    } satisfies BotSharing);
    await renderSection();
    await vi.waitFor(() => {
      expect(mounted!.container.textContent).toContain("2 chosen people");
    });
    expect(mounted!.container.querySelector("button")).toBeNull();
  });

  it("opens the dialog, explains dedicated computer migration, and saves chosen people", async () => {
    const onChanged = vi.fn(async () => undefined);
    await renderSection({ onChanged });
    await vi.waitFor(() => button("Change"));

    await click(button("Change"));
    await click(button("Chosen people"));

    expect(document.querySelector('[data-testid="bot-sharing-computer"]')?.textContent).toContain(
      "its own computer",
    );

    const bob = await vi.waitFor(() => {
      const row = [...document.querySelectorAll("label")].find((label) =>
        label.textContent?.includes("Bob"),
      );
      const box = row?.querySelector<HTMLElement>('[role="checkbox"]');
      if (!box) throw new Error("No checkbox for Bob");
      return box;
    });
    await click(bob);
    await click(button("Save"));

    expect(setSharing).toHaveBeenCalledWith({
      botId: "bot-1",
      mode: "selected",
      memberIds: ["user-bob"],
    });
    await vi.waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  });

  it("shows a toast if the bot cannot refresh after a successful save", async () => {
    const onChanged = vi.fn(async () => {
      throw new Error("network hiccup");
    });
    await renderSection({ onChanged });
    await vi.waitFor(() => button("Change"));

    await click(button("Change"));
    await click(button("Save"));

    await vi.waitFor(() => {
      expect(toastError).toHaveBeenCalledOnce();
    });
  });
});
