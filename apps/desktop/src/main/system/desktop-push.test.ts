import { describe, expect, it, vi } from "vitest";
import { chatFromLaunch, createDesktopPush, desktopPushEnvironment } from "./desktop-push.js";

describe("desktop push", () => {
  it("reads the chat a notification click launched the app for", () => {
    expect(
      chatFromLaunch({
        actionIdentifier: "com.apple.UNNotificationDefaultActionIdentifier",
        userInfo: { aps: {}, botId: "bot-1", threadId: "thread-1", spaceId: "space-1" },
      }),
    ).toEqual({ botId: "bot-1", threadId: "thread-1", spaceId: "space-1" });
    const question = {
      botId: "bot-1",
      threadId: "thread-1",
      spaceId: "space-1",
      externalConversationId: "conversation-1",
    };
    expect(chatFromLaunch({ userInfo: question })).toEqual(question);
    expect(chatFromLaunch({})).toBeNull();
    expect(chatFromLaunch({ userInfo: { botId: "bot-1" } })).toBeNull();
    expect(chatFromLaunch(undefined)).toBeNull();
  });

  it("hands the opened chat to the app's page once", () => {
    const push = createDesktopPush({ enabled: true, register: async () => "token" });
    push.launched({ userInfo: { botId: "bot-1", threadId: "thread-1", groupId: "group-1" } });
    expect(push.takeOpened()).toEqual({
      botId: "bot-1",
      threadId: "thread-1",
      groupId: "group-1",
    });
    expect(push.takeOpened()).toBeNull();
  });

  it("shares an in-flight registration but refreshes the token on reload", async () => {
    const register = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("rotated");
    const push = createDesktopPush({ enabled: true, register });
    await expect(push.token()).rejects.toThrow("offline");
    expect(await Promise.all([push.token(), push.token()])).toEqual(["first", "first"]);
    expect(await push.token()).toBe("rotated");
  });

  it("never asks macOS for a token in a build without push", async () => {
    const register = vi.fn(async () => "token");
    const push = createDesktopPush({ enabled: false, register });
    expect(await push.token()).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it("reads the build's push environment and nothing else", () => {
    expect(desktopPushEnvironment("production")).toBe("production");
    expect(desktopPushEnvironment("development")).toBe("development");
    expect(desktopPushEnvironment("1")).toBeUndefined();
    expect(desktopPushEnvironment(undefined)).toBeUndefined();
  });
});
