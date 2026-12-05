// @vitest-environment jsdom
import type { Bot } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act, Suspense } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { ShellDialogsState } from "../shell-dialogs";
import { ChatContextMenu } from "./chat-context-menu";

vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({
    t: (parts: TemplateStringsArray, ...values: unknown[]) =>
      parts.reduce((text, part, i) => text + part + (values[i] ?? ""), ""),
    i18n: { date: () => "" },
  }),
}));
vi.mock("@rakazo/ui-web", async (importOriginal) => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    ...(await importOriginal<object>()),
    ContextMenuContent: ({ children, "aria-label": label }: ComponentProps<"div">) => (
      <div role="menu" aria-label={label}>
        {children}
      </div>
    ),
    ContextMenuItem: ({ children, onClick }: ComponentProps<"button">) => (
      <button type="button" role="menuitem" onClick={onClick}>
        {children}
      </button>
    ),
    ContextMenuSeparator: () => null,
    ContextMenuSub: Pass,
    ContextMenuSubTrigger: Pass,
    ContextMenuSubContent: () => null,
  };
});

const bot = {
  id: "bot-a",
  name: "Ada",
  pinned: false,
  sectionId: null,
  unread: false,
  snoozedUntil: null,
} as unknown as Bot;
let container: HTMLDivElement;
let root: Root;
const onStopRun = vi.fn();
const onClose = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onStopRun.mockReset();
  onClose.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function openMenu(chat: { bot: Bot }, runningChatId: string | null) {
  const runningChat = runningChatId ? { id: runningChatId, stop: onStopRun } : null;
  await act(async () => {
    root.render(
      <Suspense fallback={null}>
        <ChatContextMenu
          rpc={{} as ReturnType<typeof createSpaceRpc>}
          bot={chat.bot}
          group={undefined}
          sections={[]}
          spaceId="space-a"
          onClose={onClose}
          refreshBots={async () => undefined}
          read={{
            markBotRead: async () => undefined,
            markBotUnread: async () => undefined,
            toggleGroupUnread: () => undefined,
          }}
          snooze={() => undefined}
          dialogs={{} as ShellDialogsState}
          openChatSettings={() => undefined}
          navigate={() => undefined}
          runningChat={runningChat}
        />
      </Suspense>,
    );
  });
  // The menu loads lazily.
  await vi.waitFor(() => expect(container.querySelector('[role="menu"]')).not.toBeNull());
}

const item = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (button) => button.textContent === label,
  );

describe("stopping a reply from the chat menu", () => {
  it("offers Stop the bot on the open chat while its reply runs", async () => {
    await openMenu({ bot }, "bot-a");
    await act(async () => item("Stop the bot")?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStopRun).toHaveBeenCalledOnce();
  });

  it("leaves it out while nothing runs, and on other chats", async () => {
    await openMenu({ bot }, null);
    expect(item("Clear conversation")).toBeDefined();
    expect(item("Stop the bot")).toBeUndefined();
    await openMenu({ bot }, "bot-b");
    expect(item("Stop the bot")).toBeUndefined();
  });
});
