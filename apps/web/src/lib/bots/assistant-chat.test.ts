import type { McpServer } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { assistantChatConnections } from "./assistant-chat";

const direct = {
  id: "muse",
  transport: "streamable_http",
  endpoint: "http://127.0.0.1:2351/rakazo/assistant/direct",
  enabled: true,
  organization: false,
  allBots: false,
  availability: { allSpaces: false, spaceIds: ["private"] },
} as McpServer;

const assignment = {
  serverId: "muse",
  botId: "bot",
  allowAllTools: false,
  allowedTools: ["assistant_chat"],
};

it("offers only a personal Muse connection assigned to this bot alone", () => {
  const servers = [
    direct,
    { ...direct, id: "disabled", enabled: false },
    { ...direct, id: "organization", organization: true },
    { ...direct, id: "all-bots", allBots: true },
    { ...direct, id: "all-spaces", availability: { allSpaces: true, spaceIds: ["private"] } },
    { ...direct, id: "installed", installId: "plugin" },
    { ...direct, id: "tool", endpoint: "http://127.0.0.1:2351/rakazo/assistant/ask" },
  ];
  expect(
    assistantChatConnections(
      "bot",
      servers,
      servers.map(({ id }) => ({
        ...assignment,
        serverId: id,
      })),
    ),
  ).toEqual([direct]);
  expect(
    assistantChatConnections("bot", [direct], [assignment, { ...assignment, botId: "second" }]),
  ).toEqual([]);
  expect(assistantChatConnections("bot", [direct], [{ ...assignment, allowedTools: [] }])).toEqual(
    [],
  );
});
