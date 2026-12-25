import { describe, expect, it } from "vitest";
import {
  availableChatApps,
  botChatApps,
  chatConnections,
  isAvailableChatApp,
  messagingChatApps,
  messagingConnectOptions,
  messagingLinkUrl,
  messagingProviderLabel,
  messagingProviderName,
  messagingProviderNamed,
} from "./messaging-providers.js";

describe("messaging provider labels", () => {
  it("names known providers and falls back to the raw id", () => {
    expect(messagingProviderName("sendblue")).toBe("iMessage");
    expect(messagingProviderName("linq")).toBe("iMessage");
    expect(messagingProviderName("linq-whatsapp")).toBe("WhatsApp");
    expect(messagingProviderName("telegram")).toBe("Telegram");
    expect(messagingProviderName("photon")).toBe("iMessage (Photon)");
    expect(messagingProviderName("teams")).toBe("Microsoft Teams");
    expect(messagingProviderName("signal")).toBe("signal");
    expect(messagingProviderName("toString")).toBe("toString");
    expect(messagingProviderName("constructor")).toBe("constructor");
  });

  it("finds a provider a user names by its id or its name", () => {
    expect(messagingProviderNamed("Slack", ["telegram", "slack"])).toBe("slack");
    expect(messagingProviderNamed("imessage", ["sendblue"])).toBe("sendblue");
    expect(messagingProviderNamed("iMessage", ["linq"])).toBe("linq");
    expect(messagingProviderNamed("slack", ["telegram"])).toBeNull();
    expect(messagingProviderNamed(" ", ["slack"])).toBeNull();
  });

  it("names extra Telegram bots after their configured name", () => {
    expect(messagingProviderName("telegram-work")).toBe("Telegram (work)");
    expect(messagingProviderLabel("telegram-work")).toBe("Telegram (work)");
  });

  it("names extra Photon projects after their configured name", () => {
    expect(messagingProviderName("photon-pm")).toBe("iMessage (pm)");
    expect(messagingProviderLabel("photon-pm")).toBe("iMessage (pm)");
  });

  it("narrows iMessage to its transport", () => {
    expect(messagingProviderLabel("sendblue", "SMS")).toBe("SMS");
    expect(messagingProviderLabel("sendblue", "fax")).toBe("iMessage");
    expect(messagingProviderLabel("linq", "RCS")).toBe("RCS");
    expect(messagingProviderLabel("linq", "SMS")).toBe("SMS");
    expect(messagingProviderLabel("linq", "fax")).toBe("iMessage");
  });
});

it("offers Slack authorization once, including before a workspace is installed", () => {
  expect(messagingConnectOptions(["slack", "telegram", "slack"], true)).toEqual([
    { provider: "slack", method: "install" },
    { provider: "telegram", method: "link" },
  ]);
  expect(messagingConnectOptions([], true)).toEqual([{ provider: "slack", method: "install" }]);
  expect(messagingConnectOptions(["slack"], false)).toEqual([
    { provider: "slack", method: "link" },
  ]);
});

it("recognizes a catalog app that is also a chat app people can connect here", () => {
  const chatApps = availableChatApps(["telegram"], true);
  expect(chatApps).toEqual(["telegram", "slack"]);
  expect(isAvailableChatApp({ name: "Slack", slug: "SLACK" }, chatApps)).toBe(true);
  expect(isAvailableChatApp({ name: "Telegram Bot", slug: "telegram" }, chatApps)).toBe(true);
  expect(isAvailableChatApp({ name: "Notion", slug: "notion" }, chatApps)).toBe(false);
  expect(isAvailableChatApp({ name: "Slack", slug: "slack" }, [])).toBe(false);
  expect(isAvailableChatApp({ name: "Telegram", slug: "tg" }, ["telegram-work"])).toBe(true);
  expect(isAvailableChatApp({ name: "WhatsApp", slug: "whatsapp" }, ["linq-whatsapp"])).toBe(true);
  expect(isAvailableChatApp({ name: "iMessage", slug: "imessage" }, ["linq"])).toBe(true);
  expect(isAvailableChatApp({ name: "iMessage", slug: "imessage" }, ["linq-whatsapp"])).toBe(false);
});

describe("messaging chat apps", () => {
  it("lists an app with saved workspaces once, beside them, even when it also links with a code", () => {
    const apps = messagingChatApps({
      providers: ["slack", "telegram"],
      installAvailable: false,
      installations: [{ provider: "slack" }],
      identities: [{ provider: "telegram" }, { provider: "slack" }, { provider: "signal" }],
    });
    expect(apps.installProviders).toEqual(["slack"]);
    expect(apps.linkProviders).toEqual(["telegram"]);
    expect(apps.otherIdentities).toEqual([{ provider: "signal" }]);
  });

  it("keeps accounts on apps no longer offered", () => {
    const apps = messagingChatApps({
      providers: ["telegram"],
      installAvailable: false,
      installations: [],
      identities: [{ provider: "slack" }],
    });
    expect(apps).toMatchObject({ installProviders: [], linkProviders: ["telegram"] });
    expect(apps.otherIdentities).toEqual([{ provider: "slack" }]);
  });
});

describe("botChatApps", () => {
  it("offers only the chat apps connected to this bot, each name once", () => {
    expect(
      botChatApps(
        "bot-1",
        [
          { botId: "bot-2", provider: "telegram" },
          { botId: "bot-1", provider: "sendblue" },
          { botId: "bot-1", provider: "slack" },
          { botId: "bot-1", provider: "linq" },
        ],
        ["telegram", "sendblue", "slack", "linq"],
      ),
    ).toEqual(["sendblue", "slack"]);
  });

  it("leaves out a link made without a workspace once workspaces connect its app", () => {
    const connections = chatConnections(
      {
        identities: [
          { botId: "bot-1", provider: "slack" },
          { botId: "bot-2", provider: "slack", workspaceSpaceId: "space-1" },
          { botId: "bot-3", provider: "telegram" },
        ],
        workspaceProviders: ["slack"],
      },
      [{ botId: "bot-4", provider: "slack" }],
    );
    expect(connections.map(({ botId }) => botId)).toEqual(["bot-2", "bot-3", "bot-4"]);
  });

  it("leaves out a connected chat app this server no longer receives", () => {
    expect(
      botChatApps(
        "bot-1",
        [
          { botId: "bot-1", provider: "telegram" },
          { botId: "bot-1", provider: "slack" },
        ],
        ["slack"],
      ),
    ).toEqual(["slack"]);
  });
});

describe("messagingLinkUrl", () => {
  it("builds one-tap link URLs for Telegram, WhatsApp, and iMessage/SMS lines", () => {
    expect(messagingLinkUrl("telegram", "@RakazoAppBot", "Z9KF-CVBD")).toBe(
      "https://t.me/RakazoAppBot?start=Z9KFCVBD",
    );
    expect(messagingLinkUrl("telegram-work", "@work_bot", "ABCD-2345")).toBe(
      "https://t.me/work_bot?start=ABCD2345",
    );
    expect(messagingLinkUrl("whatsapp", "+15550001111", "ABCD-2345")).toBe(
      "https://wa.me/15550001111?text=ABCD-2345",
    );
    expect(messagingLinkUrl("linq-whatsapp", "+33 1 55 50 00 01", "ABCD-2345")).toBe(
      "https://wa.me/33155500001?text=ABCD-2345",
    );
    expect(messagingLinkUrl("linq", "+1 (555) 000-1111", "ABCD-2345")).toBe(
      "sms:+15550001111?&body=ABCD-2345",
    );
    expect(messagingLinkUrl("sendblue", "+15550001111", "ABCD-2345")).toBe(
      "sms:+15550001111?&body=ABCD-2345",
    );
    expect(messagingLinkUrl("photon-pm", "+15550001111", "ABCD-2345")).toBe(
      "sms:+15550001111?&body=ABCD-2345",
    );
    expect(messagingLinkUrl("telegram", "RakazoAppBot", "ABCD-2345")).toBeNull();
    expect(messagingLinkUrl("whatsapp", "not-a-phone", "ABCD-2345")).toBeNull();
    expect(messagingLinkUrl("linq", "not-a-phone", "ABCD-2345")).toBeNull();
    expect(messagingLinkUrl("slack", "#general", "ABCD-2345")).toBeNull();
    expect(messagingLinkUrl("linq", "+15550001111", "   ")).toBeNull();
  });
});
