import type { ConnectionCatalogItem, MessageBlock } from "@rakazo/contracts";
import { ConnectionLabelSchema } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  appConnectCard,
  appConnectedInput,
  appConnectLabel,
  appOAuthRequest,
  connectedAppBlock,
  MCP_PRESET_CONNECTOR_ID,
  matchAppCatalog,
  mcpPresetForBlock,
  mcpPresetFormState,
  mcpPresetInstallInput,
} from "./app-connect.js";
import { mcpEndpointRequiresOAuthClient } from "./mcp-oauth-issuers.js";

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

it("routes hosted Postiz cards to OAuth and self-hosted Postiz API cards to API-key install", () => {
  const hostedBlock = {
    kind: "app_connect" as const,
    connectorId: MCP_PRESET_CONNECTOR_ID,
    provider: "postiz",
    name: "Postiz",
    description: "Schedule and publish social media posts",
    logo: null,
    status: "pending" as const,
  };
  const hostedPreset = mcpPresetForBlock(hostedBlock);
  expect(mcpPresetFormState(hostedPreset, { endpointUrl: "", token: "" })).toMatchObject({
    authMode: "oauth",
    needsToken: false,
    needsForm: false,
    endpoint: "https://api.postiz.com/mcp-oauth-dynamic",
  });
  expect(appOAuthRequest(hostedBlock, "bot-1", "thread-1", "msg-1")).toMatchObject({
    name: "Postiz",
    endpoint: "https://api.postiz.com/mcp-oauth-dynamic",
  });

  const apiBlock = { ...hostedBlock, provider: "postiz-api" };
  const apiPreset = mcpPresetForBlock(apiBlock);
  expect(mcpPresetFormState(apiPreset, { endpointUrl: "", token: "" })).toMatchObject({
    authMode: "header",
    needsToken: true,
    needsForm: true,
    canSubmit: false,
    endpoint: "https://api.postiz.com/public/v1",
  });
  expect(
    mcpPresetFormState(apiPreset, { endpointUrl: "", token: "synthetic-postiz-key" }).canSubmit,
  ).toBe(true);
  expect(appOAuthRequest(apiBlock, "bot-1", "thread-1", "msg-1")).toBeUndefined();
  expect(
    mcpPresetInstallInput({ ...apiPreset!, url: apiPreset!.url! }, "  synthetic-postiz-key  "),
  ).toEqual({
    kind: "api",
    name: "Postiz",
    source: "https://api.postiz.com/public/v1",
    credential: "synthetic-postiz-key",
    config: { preset: "postiz-api" },
  });
});
