import type { Bot } from "@rakazo/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { userBubbleColorPreference } from "../../lib/preferences/user-bubble-color-pref";
import { useActiveChat } from "./use-active-chat";

const bot = { id: "bot-1", color: "#EF4444" } as Bot;

function userBubble() {
  let bubble: ReturnType<typeof useActiveChat>["userBubble"];
  function Probe() {
    bubble = useActiveChat({
      botId: bot.id,
      groupId: undefined,
      startChat: undefined,
      bots: [bot],
      groups: [],
      now: 0,
    }).userBubble;
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return bubble;
}

afterEach(() => {
  userBubbleColorPreference.set("bot");
});

describe("useActiveChat user bubble", () => {
  it("wears the bot's color by default", () => {
    expect(userBubble()?.foreground).toBe("#FFFFFF");
  });

  it("keeps the neutral bubble when you choose Neutral", () => {
    userBubbleColorPreference.set("neutral");
    expect(userBubble()).toBeUndefined();
  });
});
