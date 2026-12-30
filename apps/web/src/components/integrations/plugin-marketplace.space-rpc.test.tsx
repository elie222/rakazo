// @vitest-environment ctrl-dom

import type { CapabilityInstall, McpServer } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider, queryClient } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { organizationsQuery } from "../../lib/spaces/organizations";
import { PluginDetail } from "./plugin-marketplace";

/** Each request as `[procedure, the Space its header names]`. */
let sent: Array<[string, string | null]>;

const source = "https://github.com/example/notes";
const preview = {
  format: "agent-plugins",
  name: "notes",
  version: "1.0.0",
  description: "Daily planning",
  author: null,
  homepage: null,
  repository: null,
  license: null,
  keywords: [],
  resolvedSha: "a".repeat(40),
  pinnedSource: `${source}@${"a".repeat(40)}`,
  digest: `sha256:${"b".repeat(64)}`,
  skills: [{ name: "plan", description: "Write" }],
  mcpServers: [
    {
      name: "notes-mcp",
      transport: "streamable_http",
      endpoint: "https://notes.example.test/mcp",
      staticHeaderKeys: [],
    },
  ],
  skipped: [],
};
const install = {
  id: "plugin-1",
  kind: "plugin",
  name: "notes",
  source,
  version: preview.resolvedSha,
  digest: preview.digest,
  secretConfigured: false,
  config: preview,
  createdAt: "",
} as CapabilityInstall;
const server = {
  id: "server-1",
  installId: install.id,
  slug: "notes-1234",
  name: "notes: notes-mcp",
  description: "",
  transport: "streamable_http",
  endpoint: "https://notes.example.test/mcp",
  headerKeys: [],
  enabled: true,
  verbatimResults: false,
  oauthStatus: "none",
  oauthClientId: null,
  health: { status: "unknown", message: null, toolCount: null, checkedAt: null },
} as unknown as McpServer;

const responses: Record<string, unknown> = {
  "capabilities/pluginPreview": preview,
  "capabilities/install": install,
  "capabilities/pluginParts": install,
  "mcp/oauth/begin": { status: "already_connected" },
  "mcp/assignments/approve": { ok: true },
  "agentSkills/list": [
    { id: "skill-db-1", installId: install.id, name: "plan", source: "plugin", readOnly: true },
  ],
  "agentSkills/get": { content: "Follow the plugin steps." },
  "spaces/list": { spaces: [{ id: "space-x", name: "X" }] },
  me: { spaceId: "space-default" },
  "organizations/list": { organizations: [], activeOrganizationId: null },
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Another tab has moved to Space Y since this one opened the plugin in Space X.
  localStorage.setItem("rakazo:space-id", "space-y");
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request, init?: RequestInit) => {
      const procedure = new URL(request.url).pathname.slice("/rpc/".length);
      sent.push([
        procedure,
        new Headers(init?.headers ?? request.headers).get("x-rakazo-space-id"),
      ]);
      return Response.json({ json: responses[procedure] ?? null });
    }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  queryClient.clear();
  responses["organizations/list"] = { organizations: [], activeOrganizationId: null };
  vi.unstubAllGlobals();
});

/** Opens the plugin in the Space that this tab's overlay is bound to. */
async function render(
  installed: boolean,
  userId: string | null = null,
  spaceId: string | null = "space-x",
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value={userId}>
          <SpaceRpcProvider spaceId={spaceId}>
            <PluginDetail
              selection={{ source, installedSource: source, name: "Notes" }}
              installs={installed ? [install] : []}
              servers={installed ? [server] : []}
              assigned={new Set()}
              activeBotId="bot-1"
              onBack={() => {}}
              onChanged={async () => {}}
            />
          </SpaceRpcProvider>
        </QueryUserProvider>
      </QueryClientProvider>,
    ),
  );
  return client;
}

async function click(name: string) {
  const found = [...host.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === name,
  );
  if (!found) throw new Error(`no button named ${name}`);
  await act(async () => found.click());
}

/** The requests sent for the plugin, leaving out the Space and organization lists. */
function pluginRequests() {
  return sent.filter(
    ([procedure]) => procedure !== "spaces/list" && procedure !== "organizations/list",
  );
}

it("previews and installs a plugin in the Space of its overlay", async () => {
  await render(false);
  await vi.waitFor(() => expect(host.textContent).toContain("notes-mcp"));
  await click("Connect");
  await vi.waitFor(() =>
    expect(pluginRequests()).toEqual([
      ["capabilities/pluginPreview", "space-x"],
      ["capabilities/install", "space-x"],
    ]),
  );
});

it("signs in, enables, opens and removes an installed plugin's parts in the Space of its overlay", async () => {
  await render(true);
  await click("Sign in");
  await click("Use in this bot");
  await click("planWrite");
  await vi.waitFor(() =>
    expect(host.querySelector('[data-testid="plugin-skill-recipe"]')?.textContent).toBe(
      "Follow the plugin steps.",
    ),
  );
  await click("Remove");
  await click("Confirm removal");
  await vi.waitFor(() =>
    expect(pluginRequests()).toEqual([
      ["mcp/oauth/begin", "space-x"],
      ["mcp/assignments/approve", "space-x"],
      ["agentSkills/list", "space-x"],
      ["agentSkills/get", "space-x"],
      ["capabilities/pluginParts", "space-x"],
    ]),
  );
});

it("resolves organization sharing controls from the overlay's Space rather than localStorage", async () => {
  responses["organizations/list"] = {
    organizations: [
      { id: "org-x", name: "Org X", role: "member", memberCount: 3, spaceIds: ["space-x"] },
      { id: "org-y", name: "Org Y", role: "owner", memberCount: 3, spaceIds: ["space-y"] },
    ],
    activeOrganizationId: "org-y",
  };
  await render(false, "user-1");
  await vi.waitFor(() =>
    expect(queryClient.getQueryData(organizationsQuery("user-1").queryKey)).toBeDefined(),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("notes-mcp"));
  expect(host.textContent).not.toContain("Install for organization");

  await act(async () => root.unmount());
  root = createRoot(host);
  queryClient.clear();
  responses["organizations/list"] = {
    organizations: [
      { id: "org-x", name: "Org X", role: "owner", memberCount: 3, spaceIds: ["space-x"] },
      { id: "org-y", name: "Org Y", role: "member", memberCount: 3, spaceIds: ["space-y"] },
    ],
    activeOrganizationId: "org-y",
  };
  await render(false, "user-1");
  await vi.waitFor(() => expect(host.textContent).toContain("Install for organization"));
});

it("resolves organization sharing controls via me.spaceId when bound to the default Space", async () => {
  responses["organizations/list"] = {
    organizations: [
      {
        id: "org-d",
        name: "Org Default",
        role: "member",
        memberCount: 3,
        spaceIds: ["space-default"],
      },
      { id: "org-y", name: "Org Y", role: "owner", memberCount: 3, spaceIds: ["space-y"] },
    ],
    activeOrganizationId: "org-y",
  };
  const client = await render(false, "user-1", null);
  await vi.waitFor(() =>
    expect(queryClient.getQueryData(organizationsQuery("user-1").queryKey)).toBeDefined(),
  );
  await vi.waitFor(() => {
    expect(sent).toContainEqual(["me", null]);
    expect(client.isFetching()).toBe(0);
  });
  await vi.waitFor(() => expect(host.textContent).toContain("notes-mcp"));
  expect(host.textContent).not.toContain("Install for organization");

  await act(async () => root.unmount());
  root = createRoot(host);
  queryClient.clear();
  responses["organizations/list"] = {
    organizations: [
      {
        id: "org-d",
        name: "Org Default",
        role: "owner",
        memberCount: 3,
        spaceIds: ["space-default"],
      },
      { id: "org-y", name: "Org Y", role: "member", memberCount: 3, spaceIds: ["space-y"] },
    ],
    activeOrganizationId: "org-y",
  };
  await render(false, "user-1", null);
  await vi.waitFor(() => expect(host.textContent).toContain("Install for organization"));
});
