import type { McpServer, ModelHeaderRow } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  mcpHeaderRows,
  mcpHeaderRowsValid,
  mcpOAuthClientInput,
  mcpServerHeaders,
  mcpServerTakesAccounts,
  mcpToolAccess,
  remoteMcpServerChanged,
  remoteMcpServerEdit,
} from "./mcp-server-update.js";

const stored = ["CF-Access-Client-Id", "CF-Access-Client-Secret"];
const [id, secret] = mcpHeaderRows(stored) as [ModelHeaderRow, ModelHeaderRow];

describe("mcpServerHeaders", () => {
  it("keeps, replaces, adds and removes headers", () => {
    expect(mcpServerHeaders([id, secret])).toEqual({
      "CF-Access-Client-Id": "",
      "CF-Access-Client-Secret": "",
    });
    expect(
      mcpServerHeaders([id, { name: " X-Team ", value: " new " }, { name: "", value: "" }]),
    ).toEqual({ "CF-Access-Client-Id": "", "X-Team": "new" });
  });

  it("puts a value typed without a name in Authorization", () => {
    expect(mcpServerHeaders([{ name: "", value: "abc" }])).toEqual({ Authorization: "abc" });
  });
});

describe("mcpHeaderRowsValid", () => {
  it("asks for a value unless the header's own is stored", () => {
    expect(mcpHeaderRowsValid([id, secret], stored)).toBe(true);
    expect(mcpHeaderRowsValid([id, { ...secret, name: "X-Secret" }], stored)).toBe(false);
    expect(mcpHeaderRowsValid([id, { name: "X-Secret", value: "new" }], stored)).toBe(true);
    expect(mcpHeaderRowsValid([{ name: "", value: "" }], stored)).toBe(true);
  });

  it("refuses two headers with one name, whatever the case", () => {
    expect(mcpHeaderRowsValid([id, { name: id.name.toLowerCase(), value: "b" }], stored)).toBe(
      false,
    );
  });
});

describe("remoteMcpServerChanged", () => {
  const server = {
    name: "Docs",
    endpoint: "https://mcp.example.com",
    transport: "streamable_http",
    headerKeys: stored,
    oauthClientId: null,
    verbatimResults: false,
  } as unknown as McpServer;

  it("notices a header added, removed or given a new value", () => {
    const edit = remoteMcpServerEdit(server);
    const changed = (headers: ModelHeaderRow[]) =>
      remoteMcpServerChanged(server, { ...edit, headers });
    expect(changed(edit.headers)).toBe(false);
    expect(changed([id, secret, { name: "", value: "" }])).toBe(false);
    expect(changed([id])).toBe(true);
    expect(changed([id, { ...secret, value: "new" }])).toBe(true);
    expect(changed([id, secret, { name: "X-Team", value: "a" }])).toBe(true);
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
