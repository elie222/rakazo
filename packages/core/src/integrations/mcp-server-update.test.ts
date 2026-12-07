import type { McpServer } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  mcpAdvancedInUse,
  mcpHeaderEditValid,
  mcpOAuthClientInput,
  mcpSavedOAuthClientToCreate,
  mcpSavedOAuthClientUpdate,
  mcpSavedOAuthClientValid,
  mcpServerAccountInput,
  mcpServerHeaders,
  mcpServerTakesAccounts,
  remoteMcpServerChanged,
  remoteMcpServerEdit,
  remoteMcpServerUpdate,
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

  it("treats a linked saved OAuth client as distinct from an inline client", () => {
    const stored = {
      oauthClientId: "cid-1",
      oauthAuthorizationServer: "https://issuer.example.test/",
      oauthClientRefId: "saved-1",
    };
    expect(
      mcpOAuthClientInput({ clientId: "", clientSecret: "", scope: "", params: "", stored }),
    ).toBe(undefined);
    expect(
      mcpOAuthClientInput({ clientId: "cid-1", clientSecret: "", scope: "", params: "", stored }),
    ).toMatchObject({ clientId: "cid-1" });
  });
});

describe("saved OAuth client form helpers", () => {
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
    oauthClientRefId: null,
    oauthClientName: null,
    health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
    enabled: true,
    verbatimResults: false,
    revision: 1,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };

  it("adds accounts to the member's own servers in their Space, local ones where they may add them", () => {
    const local = { ...baseServer, transport: "stdio" as const, endpoint: null, command: "npx" };
    expect(mcpServerTakesAccounts(baseServer, "space-1", false)).toBe(true);
    expect(mcpServerTakesAccounts(local, "space-1", true)).toBe(true);
    expect(mcpServerTakesAccounts(local, "space-1", false)).toBe(false);
    expect(mcpServerTakesAccounts(baseServer, "space-2", true)).toBe(false);
    // A plugin's server comes and goes with the plugin.
    expect(mcpServerTakesAccounts({ ...baseServer, installId: "install-1" }, "space-1", true)).toBe(
      false,
    );
    expect(mcpServerTakesAccounts({ ...baseServer, accountOfId: "srv-0" }, "space-1", true)).toBe(
      false,
    );
    // An organization's server is signed in once for every member.
    expect(
      mcpServerTakesAccounts(
        { ...baseServer, organization: true, manageable: true },
        "space-1",
        true,
      ),
    ).toBe(false);
  });

  it("sends a local server's account its own environment and authorization server, no header", () => {
    const draft = {
      name: " Work ",
      headerName: "X-Api-Key",
      headerValue: "ignored",
      oauthClientRefId: null,
      oauthClientId: "work-client",
      oauthClientSecret: "",
      oauthScope: "",
      oauthParams: "",
      saveOAuthClient: false,
      oauthClientName: "",
    };
    expect(
      mcpServerAccountInput("srv-1", draft, {
        authorizationServer: "https://auth.example.test",
        args: " ",
        env: { TOKEN: "{{oauth.access_token}}" },
        files: {},
      }),
    ).toEqual({
      id: "srv-1",
      name: "Work",
      headers: {},
      oauthClient: { clientId: "work-client", authorizationServer: "https://auth.example.test" },
      env: { TOKEN: "{{oauth.access_token}}" },
      files: {},
    });
  });

  it("tracks saved client attachment, switching, detaching, and creating", () => {
    const edit = remoteMcpServerEdit(baseServer);
    expect(remoteMcpServerChanged(baseServer, edit)).toBe(false);

    const attached = { ...edit, oauthClientRefId: "saved-1" };
    expect(remoteMcpServerChanged(baseServer, attached)).toBe(true);
    expect(remoteMcpServerUpdate(baseServer, attached)).toMatchObject({
      oauthClientRefId: "saved-1",
    });
    expect(remoteMcpServerUpdate(baseServer, attached)?.oauthClient).toBeUndefined();

    const linkedServer: McpServer = {
      ...baseServer,
      oauthClientId: "cid-1",
      oauthClientRefId: "saved-1",
      oauthClientName: "Google (Personal)",
    };
    expect(mcpAdvancedInUse(linkedServer)).toBe(true);
    const linkedEdit = remoteMcpServerEdit(linkedServer);
    expect(linkedEdit.oauthClientRefId).toBe("saved-1");
    expect(linkedEdit.oauthClientId).toBe("");
    expect(remoteMcpServerChanged(linkedServer, linkedEdit)).toBe(false);

    const detached = { ...linkedEdit, oauthClientRefId: null };
    expect(remoteMcpServerChanged(linkedServer, detached)).toBe(true);
    expect(remoteMcpServerUpdate(linkedServer, detached)).toMatchObject({
      oauthClientRefId: null,
    });
  });

  it("sends a custom client marked for reuse as one to create with the server", () => {
    const edit = {
      ...remoteMcpServerEdit(baseServer),
      oauthClientId: " cid-1 ",
      oauthClientSecret: "secret-1",
      oauthScope: " openid ",
      saveOAuthClient: true,
      oauthClientName: " Google (Work) ",
    };
    expect(remoteMcpServerUpdate(baseServer, edit)).toMatchObject({
      newOAuthClient: {
        name: "Google (Work)",
        clientId: "cid-1",
        clientSecret: "secret-1",
        scope: "openid",
      },
    });
    expect(remoteMcpServerUpdate(baseServer, edit)?.oauthClient).toBeUndefined();
    expect(mcpSavedOAuthClientToCreate({ ...edit, saveOAuthClient: false })).toBeUndefined();
    expect(mcpSavedOAuthClientToCreate({ ...edit, oauthClientRefId: "saved-1" })).toBeUndefined();
  });

  it("builds a saved client edit that sets or clears the secret, never both", () => {
    const draft = { id: "saved-1", name: " Google ", clientSecret: "new", clearSecret: false };
    expect(mcpSavedOAuthClientUpdate(draft)).toEqual({
      id: "saved-1",
      name: "Google",
      clientSecret: "new",
    });
    expect(mcpSavedOAuthClientUpdate({ ...draft, clearSecret: true })).toEqual({
      id: "saved-1",
      name: "Google",
      clearSecret: true,
    });
    expect(mcpSavedOAuthClientUpdate({ ...draft, clientSecret: "" })).toEqual({
      id: "saved-1",
      name: "Google",
    });
  });

  it("requires a credential name only when saving a custom client for reuse", () => {
    expect(
      mcpSavedOAuthClientValid({
        oauthClientRefId: null,
        oauthClientId: "cid-1",
        saveOAuthClient: true,
        oauthClientName: "  ",
      }),
    ).toBe(false);
    expect(
      mcpSavedOAuthClientValid({
        oauthClientRefId: null,
        oauthClientId: "cid-1",
        saveOAuthClient: true,
        oauthClientName: "Google (Personal)",
      }),
    ).toBe(true);
    expect(
      mcpSavedOAuthClientValid({
        oauthClientRefId: "saved-1",
        oauthClientId: "",
        saveOAuthClient: true,
        oauthClientName: "",
      }),
    ).toBe(true);
  });
});
