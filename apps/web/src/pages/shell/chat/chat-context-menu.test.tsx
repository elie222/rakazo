// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Bot } from "@rakazo/contracts";
import { ContextMenu } from "@rakazo/ui-web";
import { act, Suspense } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../../lib/query/rpc";
import type { ShellDialogsState } from "../shell-dialogs";
import { ChatContextMenu } from "./chat-context-menu";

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
  i18n.load("en", {});
  i18n.activate("en");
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

async function openMenu(chat: { bot: Bot }, runningChatId: string | null, sending = false) {
  const runningChat = runningChatId ? { id: runningChatId, sending, stopRun: onStopRun } : null;
  await act(async () => {
    root.render(
      <I18nProvider i18n={i18n}>
        <ContextMenu open>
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
          </Suspense>
        </ContextMenu>
      </I18nProvider>,
    );
  });
  // The menu loads lazily.
  await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
}

const item = (label: string) =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (button) => button.textContent === label,
  );

describe("stopping a reply from the chat menu", () => {
  it("offers Stop the bot on the open chat while its reply runs", async () => {
    await openMenu({ bot }, "bot-a");
    await act(async () => item("Stop the bot")?.click());
    expect(onClose).toHaveBeenCalledOnce();
    expect(onStopRun).toHaveBeenCalledOnce();
  });

  it("waits while a message is on its way, as a stop then would do nothing", async () => {
    await openMenu({ bot }, "bot-a", true);
    const stop = item("Stop the bot");
    expect(stop?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => stop?.click());
    expect(onStopRun).not.toHaveBeenCalled();
  });

  it("leaves it out while nothing runs, and on other chats", async () => {
    await openMenu({ bot }, null);
    expect(item("Clear conversation")).toBeDefined();
    expect(item("Stop the bot")).toBeUndefined();
    await openMenu({ bot }, "bot-b");
    expect(item("Stop the bot")).toBeUndefined();
  });
});
