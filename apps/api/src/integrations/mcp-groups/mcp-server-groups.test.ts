import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  chosenServers,
  groupScope,
  mcpServerGroupsFromEnv,
  operatorClientFor,
  parseMcpServerGroups,
  sameMcpEndpoint,
} from "./mcp-server-groups.js";

const SECRET = "fake-secret-that-must-not-be-echoed";

const group = (overrides: Record<string, unknown> = {}) => ({
  id: "workspace",
  name: "Workspace",
  issuer: "https://auth.example.test/",
  clientId: "client-1",
  clientSecret: SECRET,
  authorizationParams: "access_type=offline&prompt=consent",
  servers: [
    {
      name: "Files",
      url: "https://files.example.test/mcp",
      scopes: ["https://scope.example.test/files"],
    },
    {
      name: "Mail Box",
      url: "https://mail.example.test/mcp",
      scopes: "https://scope.example.test/mail https://scope.example.test/files",
    },
  ],
  ...overrides,
});
const parse = (value: unknown) => parseMcpServerGroups(JSON.stringify(value));

describe("MCP server group icons", () => {
  it("keeps an https icon and leaves it unset when none is configured", () => {
    const [withIcon] = parse([group({ icon: "https://logos.example.test/workspace.png" })]);
    expect(withIcon?.icon).toBe("https://logos.example.test/workspace.png");
    const [without] = parse([group()]);
    expect(without?.icon).toBeUndefined();
  });

  it("rejects an icon that is not an https URL, naming the field", () => {
    expect(() => parse([group({ icon: "http://logos.example.test/a.png" })])).toThrow(
      "is invalid at [0].icon: must be an https URL",
    );
    expect(() => parse([group({ icon: "not a url" })])).toThrow("[0].icon");
  });
});

describe("MCP server group configuration", () => {
  it("reads groups with scopes as a list or a space-separated string", () => {
    const [parsed] = parse([group()]);

    expect(parsed).toMatchObject({
      id: "workspace",
      name: "Workspace",
      issuer: "https://auth.example.test/",
      clientId: "client-1",
      authorizationParams: "access_type=offline&prompt=consent",
    });
    expect(parsed?.servers.map((server) => [server.name, server.slug, server.scopes])).toEqual([
      ["Files", "workspace-files", ["https://scope.example.test/files"]],
      [
        "Mail Box",
        "workspace-mail-box",
        ["https://scope.example.test/mail", "https://scope.example.test/files"],
      ],
    ]);
  });

  it("requests each scope once for the whole group", () => {
    const [parsed] = parse([group()]);

    expect(groupScope(parsed!).split(" ")).toEqual([
      "https://scope.example.test/files",
      "https://scope.example.test/mail",
    ]);
  });

  it("allows a public client with no secret or extra parameters", () => {
    const [parsed] = parse([group({ clientSecret: undefined, authorizationParams: undefined })]);

    expect(parsed?.clientSecret).toBeUndefined();
    expect(parsed?.authorizationParams).toBeUndefined();
  });

  it.each([
    ["not JSON", "{", "MCP_SERVER_GROUPS must be valid JSON"],
    ["not a list", '{"id":"x"}', "MCP_SERVER_GROUPS is invalid at the top level"],
  ])("names the problem when the setting is %s", (_name, text, message) => {
    expect(() => parseMcpServerGroups(text)).toThrow(message);
  });

  it.each([
    ["an id that is not a slug", group({ id: "Not A Slug" }), ".id"],
    ["no client id", group({ clientId: "" }), ".clientId"],
    ["an issuer that is not a URL", group({ issuer: "accounts" }), ".issuer"],
    ["an issuer with credentials", group({ issuer: "https://u:p@auth.example.test" }), ".issuer"],
    ["no servers", group({ servers: [] }), ".servers"],
    [
      "a server with no scopes",
      group({ servers: [{ name: "Files", url: "https://files.example.test/mcp", scopes: [] }] }),
      ".servers[0].scopes",
    ],
    [
      "a server address with a token in it",
      group({
        servers: [
          { name: "Files", url: "https://user:pw@files.example.test/mcp", scopes: ["read"] },
        ],
      }),
      ".servers[0].url",
    ],
    [
      "a server address ending in a bare hash",
      group({
        servers: [{ name: "Files", url: "https://files.example.test/mcp#", scopes: ["read"] }],
      }),
      ".servers[0].url",
    ],
    [
      "parameters that set the flow's own",
      group({ authorizationParams: "redirect_uri=https://evil.example.test" }),
      ".authorizationParams",
    ],
  ])("refuses %s, naming the field", (_name, entry, field) => {
    expect(() => parse([entry])).toThrow(`MCP_SERVER_GROUPS is invalid at [0]${field}`);
  });

  it("refuses the same group, server address or server name twice", () => {
    expect(() => parse([group(), group()])).toThrow('lists the group "workspace" twice');
    expect(() => parse([group(), group({ id: "other" })])).toThrow("more than once");
    const twice = [
      { name: "Files", url: "https://a.example.test/mcp", scopes: ["read"] },
      { name: "files", url: "https://b.example.test/mcp", scopes: ["read"] },
    ];
    expect(() => parse([group({ servers: twice })])).toThrow(
      'uses the server slug "workspace-files" more than once',
    );
  });

  it("refuses a slug two groups would share", () => {
    const fooBar = group({
      id: "acme",
      servers: [{ name: "Foo Bar", url: "https://a.example.test/mcp", scopes: ["read"] }],
    });
    const bar = group({
      id: "acme-foo",
      servers: [{ name: "Bar", url: "https://b.example.test/mcp", scopes: ["read"] }],
    });
    expect(() => parse([fooBar, bar])).toThrow(
      'uses the server slug "acme-foo-bar" more than once',
    );
  });

  it("does not repeat a query token when the same address is listed twice", () => {
    const token = "endpoint-token-value";
    const url = `https://files.example.test/mcp?access_token=${token}`;
    const text = JSON.stringify([
      group({
        servers: [
          { name: "Files", url, scopes: ["read"] },
          { name: "Docs", url, scopes: ["read"] },
        ],
      }),
    ]);
    expect(() => parseMcpServerGroups(text)).toThrow(
      "MCP_SERVER_GROUPS is invalid at [0].servers[1].url: listed more than once",
    );
    try {
      parseMcpServerGroups(text);
    } catch (error) {
      expect(String(error)).not.toContain(token);
      expect(String(error)).not.toContain(url);
    }
  });

  it("never repeats the client secret in a failure", () => {
    const failures = [
      `[{"clientSecret":"${SECRET}"`,
      JSON.stringify([group({ id: "BAD" })]),
      JSON.stringify([group({ servers: "nope" })]),
      JSON.stringify([group(), group()]),
    ];
    for (const text of failures) {
      let message = "";
      try {
        parseMcpServerGroups(text);
      } catch (error) {
        message = String(error);
      }
      expect(message).not.toBe("");
      expect(message).not.toContain(SECRET);
    }
  });

  it("treats the same address in another form as the same server", () => {
    expect(sameMcpEndpoint("https://files.example.test", "https://files.example.test/")).toBe(true);
    expect(sameMcpEndpoint("https://files.example.test/a", "https://files.example.test/b")).toBe(
      false,
    );
    expect(sameMcpEndpoint(null, "https://files.example.test/")).toBe(false);
    expect(sameMcpEndpoint("not a url", "https://files.example.test/")).toBe(false);
  });
});

describe("MCP_SERVER_GROUPS in the environment", () => {
  it("has no groups unless the operator sets some", () => {
    expect(mcpServerGroupsFromEnv({})).toEqual([]);
    expect(mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS: "  " })).toEqual([]);
  });

  it("reads inline JSON", () => {
    const groups = mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS: JSON.stringify([group()]) });

    expect(groups.map((entry) => entry.id)).toEqual(["workspace"]);
  });

  it("reads a file, and says which setting a bad file came from", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-groups-"));
    const good = join(dir, "groups.json");
    const bad = join(dir, "bad.json");
    writeFileSync(good, JSON.stringify([group()]));
    writeFileSync(bad, "{");

    expect(mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS_FILE: good })).toHaveLength(1);
    expect(() => mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS_FILE: bad })).toThrow(
      "MCP_SERVER_GROUPS_FILE must be valid JSON",
    );
    expect(() => mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS_FILE: join(dir, "missing") })).toThrow(
      "MCP_SERVER_GROUPS_FILE could not be read",
    );
  });

  it("refuses both settings at once", () => {
    expect(() =>
      mcpServerGroupsFromEnv({ MCP_SERVER_GROUPS: "[]", MCP_SERVER_GROUPS_FILE: "/tmp/x" }),
    ).toThrow("not both");
  });
});

describe("MCP server group apps picked on connect", () => {
  it("connects every app when none are named, else only the named ones", () => {
    const [parsed] = parse([group()]);
    expect(chosenServers(parsed!, undefined).map((server) => server.name)).toEqual([
      "Files",
      "Mail Box",
    ]);
    expect(chosenServers(parsed!, ["Mail Box"]).map((server) => server.name)).toEqual(["Mail Box"]);
  });

  it("refuses an app the group does not have", () => {
    const [parsed] = parse([group()]);
    expect(() => chosenServers(parsed!, ["Files", "Calendar"])).toThrow(
      "Workspace has no app named Calendar.",
    );
  });

  it("asks only for the scopes of the apps picked", () => {
    const [parsed] = parse([group()]);
    expect(groupScope(parsed!, [parsed!.servers[0]!])).toBe("https://scope.example.test/files");
  });
});

describe("the operator's client for a server added on its own", () => {
  it("gives a server at a group's address the group's client with that server's scopes", () => {
    const groups = parse([group()]);
    expect(operatorClientFor(groups, "https://mail.example.test/mcp")).toEqual({
      clientId: "client-1",
      clientSecret: SECRET,
      scope: "https://scope.example.test/mail https://scope.example.test/files",
      authorizationParams: "access_type=offline&prompt=consent",
      authorizationServer: "https://auth.example.test/",
    });
    // The same address written another way is the same server.
    expect(operatorClientFor(groups, "https://FILES.example.test/mcp")?.scope).toBe(
      "https://scope.example.test/files",
    );
  });

  it("gives nothing to another address, a server without one, or when no groups are set", () => {
    const groups = parse([group()]);
    expect(operatorClientFor(groups, "https://other.example.test/mcp")).toBeUndefined();
    expect(operatorClientFor(groups, null)).toBeUndefined();
    expect(operatorClientFor(undefined, "https://mail.example.test/mcp")).toBeUndefined();
  });

  it("leaves out a client secret and parameters the group does not have", () => {
    const groups = parse([group({ clientSecret: undefined, authorizationParams: undefined })]);
    expect(operatorClientFor(groups, "https://files.example.test/mcp")).toEqual({
      clientId: "client-1",
      scope: "https://scope.example.test/files",
      authorizationServer: "https://auth.example.test/",
    });
  });
});
