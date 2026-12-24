import type { ConnectionCatalogItem, MessageBlock } from "@rakazo/contracts";
import { ConnectionLabelSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  appConnectCard,
  appConnectedInput,
  appConnectLabel,
  connectedAppBlock,
  directMcpConnection,
  matchAppCatalog,
  mcpPresetCatalogItem,
} from "./app-connect.js";
import { mcpEndpointRequiresOAuthClient } from "./mcp-oauth-issuers.js";

it("shows a direct connection only after sign-in and retries on the same primary server", () => {
  const preset = { url: "https://design.example.test" };
  const pending = {
    id: "primary",
    createdAt: "2026-01-01",
    endpoint: `${preset.url}/`,
    enabled: true,
    oauthStatus: "none",
  } as const;
  const connected = { ...pending, oauthStatus: "connected" } as const;
  const ignored = [
    { ...connected, endpoint: `${preset.url}/other` },
    { ...connected, enabled: false },
    { ...connected, accountOfId: "primary" },
  ];
  expect(directMcpConnection(preset, ignored)).toEqual({ state: "add" });
  expect(directMcpConnection(preset, [...ignored, pending])).toEqual({
    state: "add",
    server: pending,
  });
  const newer = { ...pending, id: "another", createdAt: "2026-02-01" };
  expect(directMcpConnection(preset, [newer, connected])).toEqual({
    state: "added",
    server: connected,
  });
  const expired = { ...connected, oauthStatus: "reconnect" } as const;
  expect(directMcpConnection(preset, [expired])).toEqual({ state: "reconnect", server: expired });
});

const entry: ConnectionCatalogItem = {
  connectorId: "catalog",
  slug: "googlecalendar",
  name: "Google Calendar",
  logo: null,
  connected: false,
  noAuth: false,
};
describe("inline app cards", () => {
  it("uses a catalog description for an app without curated copy", () => {
    const card = appConnectCard({
      ...entry,
      slug: "example-drive",
      name: "Example Drive",
      description: "  Organize your files.\nSearch folders.  ",
    });
    expect(card.description).toBe("Organize your files. Search folders.");
  });
  it("reads a card that names no connector as the default the caller gives", () => {
    const { connectorId: _omitted, ...unnamed } = appConnectCard(entry);
    expect(connectedAppBlock(unnamed, "catalog", "gcal", "catalog")).toEqual({
      ...unnamed,
      status: "connected",
    });
    expect(connectedAppBlock(unnamed, "catalog", "gcal", "another")).toBe(unnamed);
  });
  it("matches exact names, slugs, and featured aliases", () => {
    for (const query of ["GOOGLECALENDAR", "Google Calendar", "gcal"])
      expect(matchAppCatalog([entry], query)).toBe(entry);
    expect(matchAppCatalog([entry], "unknown")).toBeUndefined();
    const design = mcpPresetCatalogItem(
      { id: "paper-design", name: "Paper", url: "https://mcp.paper.design" },
      false,
    );
    expect(matchAppCatalog([design], "Paper Design")).toBe(design);
    expect(matchAppCatalog([design, entry], "paper")).toBe(design);
  });
  it("builds trusted card fields and preserves unrelated blocks", () => {
    const card = appConnectCard(entry);
    const other = { ...card, connectorId: "other" };
    const text: MessageBlock = { kind: "text", text: "hello" };
    const connected: MessageBlock = { ...card, status: "connected" };
    expect(connectedAppBlock(card, "catalog", "gcal", "first")).toEqual(connected);
    for (const block of [other, text, connected])
      expect(connectedAppBlock(block, "catalog", "gcal", "first")).toBe(block);
    expect(card.description).toBe("Search events and schedule meetings.");
    expect(appConnectedInput("bot", "group-thread", card)).toEqual({
      botId: "bot",
      threadId: "group-thread",
      connectorId: "catalog",
      provider: "googlecalendar",
    });
  });
});

describe("appConnectLabel", () => {
  it("sends a name the connection label schema accepts", () => {
    const card = appConnectCard(entry);
    expect(appConnectLabel(card)).toBe(card.name);
    expect(
      ConnectionLabelSchema.safeParse(appConnectLabel({ ...card, name: "B".repeat(200) })).success,
    ).toBe(true);
    expect(appConnectLabel({ ...card, name: " " })).toBe(card.provider);
  });
});

it("identifies known pre-registered OAuth MCP endpoints", () => {
  expect(mcpEndpointRequiresOAuthClient("https://gmailmcp.googleapis.com/mcp/v1")).toBe(true);
  expect(mcpEndpointRequiresOAuthClient("https://mcp.slack.com/mcp")).toBe(true);
  expect(mcpEndpointRequiresOAuthClient("https://mcp.stripe.com")).toBe(false);
  expect(mcpEndpointRequiresOAuthClient("http://gmailmcp.googleapis.com/mcp/v1")).toBe(false);
});
