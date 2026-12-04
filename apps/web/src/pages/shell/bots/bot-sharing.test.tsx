// @vitest-environment jsdom

import type { Bot, BotSharing } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as QueryModule from "../../../lib/query/query";

const { sharing, setSharing, listMembers } = vi.hoisted(() => ({
  sharing: vi.fn(),
  setSharing: vi.fn(),
  listMembers: vi.fn(),
}));

vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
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

vi.mock("../../../lib/query/query", async (importOriginal) => {
  const actual = await importOriginal<typeof QueryModule>();
  return {
    ...actual,
    useQueryUserId: () => "user-creator",
    spaceSeedKey: (_userId: string | null, spaceId: string | null) => ["bootstrap", spaceId],
    spaceQueries: () => ({
      bootstrap: { queryKey: () => ["bootstrap", "space-1"] },
      spaces: {
        members: {
          list: {
            queryOptions: () => ({
              queryKey: ["space-members", "space-1"],
              queryFn: () => listMembers(),
            }),
          },
        },
      },
    }),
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

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock("@rakazo/ui-web", () => ({
  SectionHeading: ({
    variant: _variant,
    ...props
  }: ComponentProps<"h3"> & { variant?: string }) => <h3 {...props} />,
  Button: ({
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => <button {...props} />,
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: ComponentProps<"input"> & {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      {...props}
    />
  ),
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({
    showCloseButton: _close,
    children,
    ...props
  }: ComponentProps<"div"> & { showCloseButton?: boolean }) => <div {...props}>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Label: ({ children, ...props }: ComponentProps<"label">) => (
    // biome-ignore lint/a11y/noLabelWithoutControl: mock wrapper for Radix Label
    <label {...props}>{children}</label>
  ),
  toast: { error: toastError },
  Toggle: ({
    pressed,
    onPressedChange,
    variant: _variant,
    ...props
  }: ComponentProps<"button"> & {
    pressed?: boolean;
    variant?: string;
    onPressedChange?: (pressed: boolean) => void;
  }) => (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={() => onPressedChange?.(!pressed)}
      {...props}
    />
  ),
}));

import { BotSharingSection } from "./bot-sharing";

const sampleBot = {
  id: "bot-1",
  name: "Scout",
  computerMode: "shared",
} as unknown as Bot;

function renderSection(props?: Partial<ComponentProps<typeof BotSharingSection>>) {
  const container = document.createElement("div");
  document.body.append(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <BotSharingSection bot={sampleBot} {...props} />
      </QueryClientProvider>,
    );
  });
  return { container, root, queryClient };
}

describe("BotSharingSection", () => {
  let mounted: { container: HTMLDivElement; root: Root } | null = null;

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
    if (mounted) {
      act(() => mounted?.root.unmount());
      mounted.container.remove();
      mounted = null;
    }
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
    mounted = renderSection();
    await vi.waitFor(() => {
      expect(mounted!.container.textContent).toContain("2 chosen people");
    });
    expect(mounted.container.querySelector("button")).toBeNull();
  });

  it("opens the dialog, explains dedicated computer migration, and saves chosen people", async () => {
    const onChanged = vi.fn(async () => undefined);
    mounted = renderSection({ onChanged });
    await vi.waitFor(() => {
      expect(mounted!.container.querySelector("button")).not.toBeNull();
    });

    const editButton = mounted.container.querySelector("button")!;
    await act(async () => {
      editButton.click();
      await flush();
    });

    const chosenToggle = Array.from(mounted.container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Chosen people"),
    )!;
    await act(async () => {
      chosenToggle.click();
      await flush();
    });

    expect(
      mounted.container.querySelector('[data-testid="bot-sharing-computer"]')?.textContent,
    ).toContain("its own computer");

    const bobCheckbox = await vi.waitFor(() => {
      const boxes = Array.from(
        mounted!.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      );
      const pick = boxes.find((cb) => !cb.disabled);
      expect(pick).toBeTruthy();
      return pick!;
    });
    await act(async () => {
      bobCheckbox.click();
      await flush();
    });

    const saveButton = Array.from(mounted.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    )!;
    await act(async () => {
      saveButton.click();
      await flush();
    });

    expect(setSharing).toHaveBeenCalledWith({
      botId: "bot-1",
      mode: "selected",
      memberIds: ["user-bob"],
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("shows a toast if the bot cannot refresh after a successful save", async () => {
    const onChanged = vi.fn(async () => {
      throw new Error("network hiccup");
    });
    mounted = renderSection({ onChanged });
    await vi.waitFor(() => {
      expect(mounted!.container.querySelector("button")).not.toBeNull();
    });

    await act(async () => {
      mounted!.container.querySelector("button")!.click();
      await flush();
    });
    await act(async () => {
      await flush();
    });
    const saveButton = Array.from(mounted.container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Save",
    )!;
    await act(async () => {
      saveButton.click();
      await flush();
    });

    await vi.waitFor(() => {
      expect(toastError).toHaveBeenCalledOnce();
    });
  });
});
