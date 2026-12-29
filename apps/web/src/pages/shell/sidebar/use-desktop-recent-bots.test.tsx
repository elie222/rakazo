// @vitest-environment ctrl-dom

import type { DesktopRecentBot, SpaceBot } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useDesktopRecentBots } from "./use-desktop-recent-bots";

it("shows the five latest unsnoozed bots across Spaces and opens a bot in its own Space", async () => {
  const openSpaceChat = { current: vi.fn() };
  const publish = vi.fn<(bots: DesktopRecentBot[]) => Promise<void>>(async () => {});
  let choose: (id: string) => void = () => {};
  const unsubscribe = vi.fn();
  // jsdom cannot decode canvas images without a native backend.
  const imageSource = vi
    .spyOn(HTMLImageElement.prototype, "src", "set")
    .mockImplementation(function (this: HTMLImageElement) {
      this.dispatchEvent(new Event("error"));
    });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("rakazoDesktop", {
    tray: {
      setRecentBots: publish,
      onOpenBot: (listener: typeof choose) => {
        choose = listener;
        return unsubscribe;
      },
    },
  });
  const spaces = [
    { bots: [makeBot(1, "personal"), makeBot(5, "personal"), makeBot(3, "personal")] },
    {
      bots: [
        makeBot(2, "team"),
        makeBot(4, "team"),
        makeBot(6, "team"),
        { ...makeBot(7, "team"), snoozedUntil: "2026-12-31T00:00:00.000Z" },
      ],
    },
  ];
  const root = createRoot(document.createElement("div"));
  function Fixture({ userId }: { userId?: string }) {
    useDesktopRecentBots(spaces, userId, Date.parse("2026-12-08T00:00:00Z"), openSpaceChat, {
      current: null,
    });
    return null;
  }

  try {
    await act(async () => root.render(<Fixture userId="user" />));
    await vi.dynamicImportSettled();
    const bots = publish.mock.lastCall?.[0];
    expect(bots?.map(({ id }) => id)).toEqual(["bot-6", "bot-5", "bot-4", "bot-3", "bot-2"]);
    expect(bots?.[0]).toMatchObject({ unread: true, icon: undefined });
    expect(imageSource).toHaveBeenCalledWith(expect.stringMatching(/^data:image\/svg\+xml,/));
    choose("bot-6");
    expect(openSpaceChat.current).toHaveBeenCalledWith("team", "/app/bot-6");

    await act(async () => root.render(<Fixture />));
    expect(publish).toHaveBeenLastCalledWith([]);
    choose("bot-6");
    expect(openSpaceChat.current).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    imageSource.mockRestore();
    vi.unstubAllGlobals();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});

function makeBot(day: number, spaceId: string): SpaceBot {
  return {
    id: `bot-${day}`,
    spaceId,
    name: `Bot ${day}`,
    title: "",
    color: "blue",
    notifyOnFinish: false,
    conversationMode: "shared",
    pinned: false,
    sectionId: null,
    unread: day === 6,
    parentBotId: null,
    preview: "",
    status: "idle",
    runErrorId: null,
    updatedAt: `2026-12-0${day}T00:00:00.000Z`,
  };
}

it("retries an unchanged menu after a failed publish and skips it after success", async () => {
  const publish = vi.fn(async (_bots: DesktopRecentBot[]) => {});
  publish.mockRejectedValueOnce(new Error("Tray unavailable"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("rakazoDesktop", { tray: { setRecentBots: publish, onOpenBot: vi.fn() } });
  const root = createRoot(document.createElement("div"));
  const spaces: { bots: SpaceBot[] }[] = [];
  const retryTray = { current: null as (() => void) | null };
  const open = { current: vi.fn() };
  function Fixture() {
    useDesktopRecentBots(spaces, "user", 0, open, retryTray);
    return null;
  }

  try {
    await act(async () => root.render(<Fixture />));
    await act(async () => retryTray.current?.());
    expect(publish).toHaveBeenCalledTimes(2);
    await act(async () => retryTray.current?.());
    expect(publish).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
