import type { McpServer } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  mcpHeaderEditValid,
  mcpOAuthClientInput,
  mcpServerHeaders,
  mcpServerTakesAccounts,
  mcpToolAccess,
} from "./mcp-server-update.js";

const stored = ["X-Api-Key", "X-Team"];
const headers = (name: string, value: string) =>
  mcpServerHeaders({ storedKeys: stored, name, value });

describe("mcpServerHeaders", () => {
  it("sends stored headers blank to keep them", () => {
    expect(headers("X-Api-Key", "")).toEqual({ "X-Api-Key": "", "X-Team": "" });
  });

  it("replaces the edited header's value", () => {
    expect(headers("X-Api-Key", " new ")).toEqual({ "X-Api-Key": "new", "X-Team": "" });
  });

  it("moves the edited header to a new name only with a new value", () => {
    expect(headers("X-Key", "new")).toEqual({ "X-Key": "new", "X-Team": "" });
    expect(headers("X-Key", "")).toEqual({ "X-Api-Key": "", "X-Team": "" });
  });

  it("removes the edited header when its name is cleared", () => {
    expect(headers("", "")).toEqual({ "X-Team": "" });
  });

  it("puts a value typed without a name in Authorization", () => {
    expect(mcpServerHeaders({ storedKeys: [], name: "", value: "abc" })).toEqual({
      Authorization: "abc",
    });
  });
});

describe("mcpHeaderEditValid", () => {
  it("asks for a value only when a stored header is renamed", () => {
    expect(mcpHeaderEditValid(stored, "X-Api-Key", "")).toBe(true);
    expect(mcpHeaderEditValid(stored, "X-Key", "")).toBe(false);
    expect(mcpHeaderEditValid(stored, "X-Key", "new")).toBe(true);
    expect(mcpHeaderEditValid(stored, "", "")).toBe(true);
    expect(mcpHeaderEditValid([], "X-Key", "")).toBe(true);
  });
});

describe("mcpOAuthClientInput", () => {
  it("sends the client only when an ID is entered", () => {
    expect(mcpOAuthClientInput({ clientId: " ", clientSecret: "s", scope: "", params: "" })).toBe(
      undefined,
    );
    expect(
      mcpOAuthClientInput({ clientId: " id ", clientSecret: "", scope: " read ", params: "" }),
    ).toEqual({
      clientId: "id",
      clientSecret: undefined,
      scope: "read",
      authorizationParams: undefined,
    });
  });

  it("keeps a stored client by not resending it until something about it changes", () => {
    const stored = {
      oauthClientId: "id",
      oauthAuthorizationServer: "https://issuer.example.test/",
    };
    const edit = { clientId: "id", clientSecret: "", scope: "", params: "", stored };
    expect(mcpOAuthClientInput(edit)).toBe(undefined);
    expect(
      mcpOAuthClientInput({ ...edit, authorizationServer: "https://issuer.example.test/" }),
    ).toBe(undefined);
    expect(mcpOAuthClientInput({ ...edit, clientSecret: "new" })).toMatchObject({
      clientId: "id",
      clientSecret: "new",
    });
    expect(mcpOAuthClientInput({ ...edit, clientId: " " })).toBe(null);
  });

  it("treats a whitespace-only client secret as blank", () => {
    expect(
      mcpOAuthClientInput({ clientId: "id", clientSecret: "   ", scope: "", params: "" }),
    ).toEqual({
      clientId: "id",
      clientSecret: undefined,
      scope: undefined,
      authorizationParams: undefined,
    });
    const stored = {
      oauthClientId: "id",
      oauthAuthorizationServer: "https://issuer.example.test/",
    };
    expect(
      mcpOAuthClientInput({
        clientId: "id",
        clientSecret: "\t\n",
        scope: "",
        params: "",
        stored,
      }),
    ).toBe(undefined);
    expect(
      mcpOAuthClientInput({
        clientId: "id",
        clientSecret: "",
        scope: "",
        params: "",
        stored,
      }),
    ).toBe(undefined);
  });
});

describe("mcpServerTakesAccounts", () => {
  const baseServer: McpServer = {
    id: "srv-1",
    spaceId: "space-1",
    slug: "gmail",
    name: "Gmail",
    description: "",
    transport: "streamable_http",
    endpoint: "https://gmail.example.test/mcp",
    command: null,
    hasArgs: false,
    envKeys: [],
    fileKeys: [],
    headerKeys: [],
    hasSecret: false,
    oauthStatus: "none",
    oauthClientId: null,
    health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
    enabled: true,
    verbatimResults: false,
    revision: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };

  it("offers other accounts only on a remote server the member added themselves", () => {
    expect(mcpServerTakesAccounts(baseServer, "space-1")).toBe(true);
    expect(mcpServerTakesAccounts(baseServer, "space-2")).toBe(false);
    // A plugin's server comes and goes with the plugin.
    expect(mcpServerTakesAccounts({ ...baseServer, installId: "install-1" }, "space-1")).toBe(
      false,
    );
  });
});

it("keeps unlisted grants revocable and distinguishes tools with the same display label", () => {
  const server = {
    id: "tracker",
    slug: "tracker",
    revision: 3,
    organizationTools: ["tracker_delete_item"],
  } as McpServer;
  const catalog = [
    { name: "delete_item", description: "Delete", approvalKey: "delete" },
    { name: "x".repeat(201), description: "Cannot be saved as an individual grant" },
  ];
  const access = mcpToolAccess(server, catalog);
  expect(access.personal).toEqual([]);
  // A member without the manager-only selection must not see cached permission choices.
  expect(
    mcpToolAccess({ ...server, organization: true, organizationTools: undefined }, catalog)
      .personal,
  ).toEqual([]);
  // Older APIs report management rights but omit the organization selection.
  const legacy = { ...server, organization: true, manageable: true, organizationTools: undefined };
  expect(mcpToolAccess(legacy, catalog).personal).toEqual([catalog[0]]);
  expect(access.choices).toEqual([
    { name: "delete_item", label: "Delete item (delete_item)", checked: false },
    { name: "tracker_delete_item", label: "Delete item (tracker_delete_item)", checked: true },
  ]);
  const both = mcpToolAccess(server, catalog, access.toggle("delete_item"));
  expect(both.request.tools).toEqual(["tracker_delete_item", "delete_item"]);
  const all = mcpToolAccess(server, catalog, both.setAll(true));
  expect(all.request.tools).toBeNull();
  expect(all.setAll(false)).toEqual(both.edit);
  expect(mcpToolAccess(server, [], access.toggle("tracker_delete_item")).request.tools).toEqual([]);
});
