// @vitest-environment jsdom

import type { Bot } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider } from "../../../lib/query/query";
import { BotSharingSection } from "./bot-sharing";

const { rpc, reportClientError } = vi.hoisted(() => ({
  rpc: {
    bootstrap: vi.fn(),
    bots: { sharing: vi.fn(), setSharing: vi.fn() },
    spaces: { members: { list: vi.fn() } },
  },
  reportClientError: vi.fn(),
}));

vi.mock("../../../lib/platform/monitoring", () => ({ reportClientError }));

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings.reduce((text, part, index) => text + part + (values[index] ?? ""), ""),
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) => (
    <>{(value === 1 ? one : other).replace("#", String(value))}</>
  ),
}));
vi.mock("@rakazo/ui-web", () => {
  const Plain = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: ComponentProps<"button"> & {
      variant?: string;
      size?: string;
    }) => <button type="button" {...props} />,
    Checkbox: ({
      checked,
      onCheckedChange,
      ...props
    }: {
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
    Dialog: Plain,
    DialogContent: Plain,
    DialogFooter: Plain,
    DialogHeader: Plain,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
    Input: (props: ComponentProps<"input">) => <input {...props} />,
    Label: Plain,
    SectionHeading: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
    Toggle: ({
      pressed,
      onPressedChange,
      children,
      ...props
    }: ComponentProps<"button"> & {
      pressed?: boolean;
      onPressedChange?: (pressed: boolean) => void;
    }) => (
      <button
        type="button"
        aria-pressed={pressed}
        onClick={() => onPressedChange?.(!pressed)}
        {...props}
      >
        {children}
      </button>
    ),
  };
});
vi.mock("../../../lib/query/rpc", () => ({
  rpc,
  rpcForSpace: () => rpc,
  createSpaceRpc: () => rpc,
  selectedSpaceId: () => "space-1",
}));
vi.mock("../../../lib/query/space-rpc", () => ({
  useSpaceRpc: () => rpc,
  useBoundSpaceId: () => "space-1",
}));

const bot = {
  id: "bot-1",
  name: "Team helper",
  spaceId: "space-1",
  computerMode: "dedicated",
} as Bot;
const owner = { userId: "user-owner", name: "Ada", email: "ada@example.test", image: null };

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  rpc.bots.sharing.mockResolvedValue({
    mode: "space",
    memberIds: [],
    memberCount: 0,
    alwaysIds: [],
    canManage: true,
  });
  rpc.bots.setSharing.mockResolvedValue({
    mode: "selected",
    memberIds: [owner.userId],
    memberCount: 1,
    alwaysIds: [],
    canManage: true,
  });
  rpc.spaces.members.list.mockResolvedValue({
    spaceName: "Team",
    members: [{ ...owner, role: "owner" }],
    canManage: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
  vi.clearAllMocks();
});

async function render(shown: Bot = bot, onChanged?: () => Promise<void>) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(
      <QueryClientProvider client={queryClient}>
        <QueryUserProvider value={owner.userId}>
          <BotSharingSection bot={shown} onChanged={onChanged} />
        </QueryUserProvider>
      </QueryClientProvider>,
    );
  });
  await act(() => flush());
}

it("shows who the bot is shared with", async () => {
  await render();
  expect(container?.textContent).toContain("Everyone in this Space");
});

async function chooseOwnerAndSave() {
  const buttonNamed = (name: string) =>
    [...(container?.querySelectorAll("button") ?? [])].find(
      (button) => button.textContent === name,
    );
  await act(async () => buttonNamed("Change")?.click());
  await act(() => flush());
  await act(async () => buttonNamed("Chosen people")?.click());
  await act(() => flush());
  const checkbox = container?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  await act(async () => checkbox?.click());
  await act(() => flush());
  await act(async () => buttonNamed("Save")?.click());
  await act(() => flush());
}

it("saves a list of chosen people", async () => {
  await render();
  await chooseOwnerAndSave();

  expect(rpc.bots.setSharing).toHaveBeenCalledWith({
    botId: bot.id,
    mode: "selected",
    memberIds: [owner.userId],
    ownComputer: false,
  });
});

it("refreshes the shell's bot after sharing", async () => {
  const onChanged = vi.fn(async () => undefined);
  await render(bot, onChanged);
  await chooseOwnerAndSave();

  expect(onChanged).toHaveBeenCalledOnce();
});

it("shows and reports a failed bot refresh after sharing", async () => {
  const onChanged = vi.fn(async () => {
    throw new Error("offline");
  });
  await render(bot, onChanged);
  await chooseOwnerAndSave();

  expect(reportClientError).toHaveBeenCalledWith(
    expect.any(Error),
    "rpc.transport",
    expect.objectContaining({ surface: "bot-sharing" }),
  );
  expect(container?.querySelector('[data-testid="bot-sharing-refresh-error"]')).not.toBeNull();
});

it("moves a bot on the Team Computer to its own computer when it is shared with chosen people", async () => {
  await render({ ...bot, computerMode: "team" });
  await chooseOwnerAndSave();

  expect(rpc.bots.setSharing).toHaveBeenCalledWith(
    expect.objectContaining({ mode: "selected", ownComputer: true }),
  );
});
