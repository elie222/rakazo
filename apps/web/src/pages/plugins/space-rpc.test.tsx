// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { deferred } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MCP_OAUTH_CHANNEL } from "../../lib/integrations/mcp-connect";
import { QueryUserProvider, queryClient } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { organizationsQuery } from "../../lib/spaces/organizations";
import { McpServersOverlay } from "../integrations/McpServersOverlay";
import { readShellOverlay, shellOverlaySearch } from "../shell/shell-overlay-url";
import { AppOverlays } from "../shell/shell-overlays";
import { DomainSearch, useDomainSearch } from "./domain-search";
import { PluginsOverlay } from "./PluginsOverlay";

/** Each request as `[procedure, the Space its header names]`. */
let sent: Array<[string, string | null]>;

const source = {
  id: "tracker-source",
  kind: "mcp",
  name: "Tracker",
  source: "https://mcp.tracker.example.test/mcp",
  secretConfigured: false,
  config: {},
  createdAt: "",
};

const directPreset = {
  id: "canvas-design",
  name: "Canvas",
  url: "https://canvas.example.test",
  category: "design",
  directSignIn: true,
  featured: true,
};

const responses: Record<string, unknown> = {
  "connections/catalog": [],
  "connections/list": [],
  "connections/begin": { connectionId: "conn-id", authorizationUrl: null },
  "connections/complete": { status: "connected" },
  "capabilities/list": [source],
  "capabilities/sourcePresets": [
    directPreset,
    {
      id: "gateway",
      name: "Gateway",
      defaultUrl: "https://gateway.example.test/mcp",
      signIn: true,
      featured: true,
    },
    { id: "notes", name: "Notes", url: "https://notes.example.test/mcp", featured: true },
  ],
  "capabilities/catalogSearch": { enabled: false, results: [] },
  "capabilities/install": source,
  "capabilities/remove": { ok: true },
  "mcp/servers/list": [],
  "mcp/servers/create": { id: "server-1" },
  "mcp/oauth/begin": { status: "already_connected" },
  "mcp/assignments/list": [],
  "marketplace/catalog": { entries: [], unavailableRegistries: [] },
  "spaces/list": { spaces: [{ id: "space-x", name: "X" }] },
  me: { spaceId: "space-default" },
  "organizations/list": { organizations: [], activeOrganizationId: null },
};

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Another tab has moved to Space Y since this one opened the overlay in Space X.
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
      return Response.json({ json: (await responses[procedure]) ?? null });
    }),
  );
});

afterEach(() => {
  localStorage.clear();
  queryClient.clear();
  responses["connections/catalog"] = [];
  responses["mcp/servers/list"] = [];
  responses["mcp/assignments/all"] = [];
  responses["bots/list"] = [];
  responses["organizations/list"] = { organizations: [], activeOrganizationId: null };
  vi.unstubAllGlobals();
});

/** Renders in the Space that this overlay was opened in. */
async function mount(
  node: ReactNode,
  options: { spaceId?: string | null; userId?: string | null } = {},
) {
  const { spaceId = "space-x", userId = null } = options;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <QueryUserProvider value={userId}>
          <SpaceRpcProvider spaceId={spaceId}>{node}</SpaceRpcProvider>
        </QueryUserProvider>
      </QueryClientProvider>,
    ),
  );
  return {
    host,
    client,
    async cleanup() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** The overlay opens in a dialog portal, so its buttons are found in the whole document. */
function button(label: string) {
  const found = [...document.body.querySelectorAll("button")].find(
    (element) => element.getAttribute("aria-label") === label || element.textContent === label,
  );
  if (!found) throw new Error(`no button named ${label}`);
  return found;
}

/** The requests a procedure sent, by the Space each named. */
function sentTo(...procedures: string[]) {
  return sent.filter(([procedure]) => procedures.includes(procedure));
}

it.each([
  {
    preset: "Gateway",
    submit: "Save and sign in",
    requests: [
      ["mcp/servers/create", "space-x"],
      ["mcp/oauth/begin", "space-x"],
    ],
  },
  { preset: "Notes", submit: "Verify and add", requests: [["capabilities/install", "space-x"]] },
])(
  "adds the $preset connector in the Space of the overlay",
  async ({ preset, submit, requests }) => {
    const view = await mount(<PluginsOverlay onClose={() => {}} />);
    try {
      await vi.waitFor(() => button(`Add ${preset}`));
      await act(async () => button(`Add ${preset}`).click());
      await act(async () => button(submit).click());
      await vi.waitFor(() =>
        expect(sentTo("mcp/servers/create", "mcp/oauth/begin", "capabilities/install")).toEqual(
          requests,
        ),
      );
    } finally {
      await view.cleanup();
    }
  },
);

async function requestInput(procedure: string) {
  const [request] = vi
    .mocked(fetch)
    .mock.calls.find(
      ([request]) => request instanceof Request && request.url.endsWith(`/rpc/${procedure}`),
    )!;
  return (await (request as Request).json()).json;
}

it("retries an unfinished catalog sign-in in its own space and manages only the authorized server", async () => {
  const server = {
    id: "canvas-server",
    name: directPreset.name,
    endpoint: directPreset.url,
    enabled: true,
    health: { status: "unknown" },
    oauthStatus: "none",
  };
  responses["mcp/servers/list"] = [server];
  const authorizationUrl = "https://canvas.example.test/authorize";
  responses["mcp/servers/connect"] = {
    server,
    signIn: { status: "authorization_required", authorizationUrl, sessionId: "attempt" },
  };
  const open = vi.spyOn(window, "open").mockReturnValue({ closed: false, close() {} } as Window);
  const callback = new BroadcastChannel(MCP_OAUTH_CHANNEL);
  const manage = vi.fn();
  const view = await mount(
    <PluginsOverlay onClose={() => {}} onOpenMcp={manage} activeBotId="active" />,
  );
  try {
    await vi.waitFor(() => button("Add Canvas"));
    await act(async () => button("Design").click());
    await act(async () => button("Add Canvas").click());
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(button("Connecting…").disabled).toBe(true);
    expect(manage).not.toHaveBeenCalled();
    callback.postMessage({ type: "mcp-oauth-failed", sessionId: "attempt" });
    await vi.waitFor(() => button("Add Canvas"));
    expect(manage).not.toHaveBeenCalled();
    await act(async () => button("Add Canvas").click());
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    responses["mcp/servers/list"] = [{ ...server, oauthStatus: "connected" }];
    callback.postMessage({ type: "mcp-oauth-complete", sessionId: "attempt" });
    await vi.waitFor(() => expect(manage).toHaveBeenCalledWith(server.id));
    await vi.waitFor(() => button("Added: Canvas"));
    await act(async () => button("Added: Canvas").click());
    expect(manage.mock.calls).toEqual([[server.id], [server.id]]);
    expect(sentTo("mcp/servers/connect", "mcp/servers/create", "capabilities/install")).toEqual([
      ["mcp/servers/connect", "space-x"],
      ["mcp/servers/connect", "space-x"],
    ]);
    expect(await requestInput("mcp/servers/connect")).toEqual({
      name: directPreset.name,
      endpoint: directPreset.url,
      redirectUri: expect.any(String),
    });
  } finally {
    callback.close();
    open.mockRestore();
    await view.cleanup();
  }
});

it("can cancel a desktop sign-in when the external browser never returns", async () => {
  const open = vi.fn(async () => undefined);
  const cancel = vi.fn(async () => undefined);
  window.rakazoDesktop = {
    platform: "darwin",
    mcpBrowser: { open, cancel, onOAuthCallback: () => () => undefined },
  } as unknown as NonNullable<Window["rakazoDesktop"]>;
  responses["mcp/servers/connect"] = {
    server: { id: "desktop-server" },
    signIn: {
      status: "authorization_required",
      authorizationUrl: "https://canvas.example.test/authorize",
      sessionId: "desktop-session",
    },
  };
  const view = await mount(<PluginsOverlay onClose={() => {}} />);
  try {
    await vi.waitFor(() => button("Add Canvas"));
    vi.useFakeTimers();
    await act(async () => button("Add Canvas").click());
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(open).toHaveBeenCalledOnce();
    await act(async () => button("Cancel sign-in to Canvas").click());
    expect(cancel).toHaveBeenCalledWith("desktop-session");
    vi.useRealTimers();
    await vi.waitFor(() => button("Add Canvas"));
    expect(sentTo("mcp/oauth/complete", "mcp/servers/agents")).toEqual([]);
  } finally {
    vi.useRealTimers();
    delete window.rakazoDesktop;
    await view.cleanup();
  }
});

it("opens the saved access settings before signing in to an all-bots connection", async () => {
  responses["mcp/servers/list"] = [
    {
      id: "existing",
      name: "Canvas",
      endpoint: directPreset.url,
      enabled: true,
      oauthStatus: "none",
      allBots: true,
      health: { status: "unknown" },
    },
  ];
  const manage = vi.fn();
  const view = await mount(<PluginsOverlay onClose={() => {}} onOpenMcp={manage} />);
  try {
    await vi.waitFor(() => button("Add Canvas"));
    await act(async () => button("Add Canvas").click());
    expect(manage).toHaveBeenCalledWith("existing");
    expect(sentTo("mcp/servers/connect", "mcp/oauth/begin")).toEqual([]);
  } finally {
    await view.cleanup();
  }
});

it("keeps the reviewed server and Space when reconnecting with popups blocked", async () => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const previous = responses["mcp/oauth/begin"];
  responses["mcp/servers/list"] = [
    {
      id: "reviewed",
      name: "Canvas",
      enabled: true,
      transport: "streamable_http",
      endpoint: directPreset.url,
      headerKeys: [],
      health: { status: "unknown" },
      oauthStatus: "reconnect",
      allBots: true,
    },
  ];
  responses["bots/list"] = [];
  responses["mcp/assignments/all"] = [];
  responses["mcp/oauth/begin"] = {
    status: "authorization_required",
    authorizationUrl: window.location.href,
    sessionId: "reconnect-attempt",
  };
  const view = await mount(
    <McpServersOverlay onClose={() => {}} accessServerId="reviewed" stdioEnabled={false} />,
  );
  const key = `${MCP_OAUTH_CHANNEL}:reconnect-attempt`;
  try {
    await vi.waitFor(() => expect(button("Reconnect OAuth").disabled).toBe(false));
    await act(async () => button("Reconnect OAuth").click());
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(localStorage.getItem(key)).toBe("space-x");
    expect(sessionStorage.getItem(`${key}:access`)).toBe("reviewed");
  } finally {
    open.mockRestore();
    sessionStorage.removeItem(`${key}:access`);
    responses["mcp/oauth/begin"] = previous;
    await view.cleanup();
  }
});

it.each([true, false])(
  "waits for slow assignments before deciding whether to open the bot picker (assigned: %s)",
  async (assigned) => {
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
    const assignments = deferred<{ serverId: string; botId: string }[]>();
    responses["mcp/servers/list"] = [
      {
        id: "chosen",
        name: "Canvas",
        transport: "streamable_http",
        enabled: true,
        endpoint: directPreset.url,
        headerKeys: [],
        health: { status: "ok" },
        oauthStatus: "connected",
        allBots: false,
      },
    ];
    responses["bots/list"] = [{ id: "bot", name: "Artist", color: "#F97316" }];
    responses["mcp/assignments/all"] = assignments.promise;
    const view = await mount(
      <McpServersOverlay onClose={() => {}} accessServerId="chosen" stdioEnabled={false} />,
    );
    const picker = () => document.querySelector('[data-testid="agent-access"] button');
    try {
      await vi.waitFor(() => button("Actions for Canvas"));
      expect(picker()).toBeNull();
      await act(async () =>
        assignments.resolve(assigned ? [{ serverId: "chosen", botId: "bot" }] : []),
      );
      await vi.waitFor(() => {
        expect(picker()?.textContent).toContain(assigned ? "Artist" : "No bots");
        expect(picker()?.getAttribute("aria-expanded")).toBe(String(!assigned));
      });
      expect(sentTo("mcp/servers/agents")).toEqual([]);
    } finally {
      await view.cleanup();
    }
  },
);

it("returns to the chosen connection in the original Space without granting access on open", async () => {
  vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
  const server = {
    id: "chosen",
    name: "Canvas",
    enabled: true,
    transport: "streamable_http",
    endpoint: directPreset.url,
    headerKeys: [],
    health: { status: "ok" },
    oauthStatus: "connected",
    allBots: false,
  };
  responses["mcp/servers/list"] = [
    { ...server, id: "other", name: "Other" },
    server,
    {
      ...server,
      id: "alternate",
      name: "Canvas (Work)",
      accountOfId: server.id,
      oauthStatus: "none",
    },
  ];
  responses["bots/list"] = [{ id: "bot", name: "Artist", color: "#F97316" }];
  responses["mcp/assignments/all"] = [];
  responses["mcp/servers/agents"] = {
    server,
    assignments: [{ serverId: server.id, botId: "bot" }],
  };
  const returned = shellOverlaySearch(new URLSearchParams("?mcp_access=chosen&space=original"));
  const view = await mount(
    <AppOverlays
      overlay={readShellOverlay(new URLSearchParams(returned))}
      setOverlay={() => {}}
      activeBotId={undefined}
      activeBot={undefined}
      activeGroupId={undefined}
      activeThreadId={undefined}
      stdioEnabled={false}
      messagingEnabled={false}
      onConnectedAppsChange={() => {}}
      onOpenBot={() => {}}
    />,
  );
  try {
    await vi.waitFor(() => button("Actions for Canvas"));
    expect(sentTo("mcp/servers/list")).toContainEqual(["mcp/servers/list", "original"]);
    expect(document.body.querySelectorAll('[data-testid="mcp-server"]')).toHaveLength(2);
    expect(document.body.textContent).toContain("Canvas (Work)");
    expect(document.body.textContent).not.toContain("Other");
    const artist = await vi.waitFor(() => {
      const option = [
        ...document.body.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'),
      ].find((item) => item.textContent === "Artist");
      expect(option?.getAttribute("aria-checked")).toBe("false");
      expect(option?.getAttribute("aria-disabled")).not.toBe("true");
      return option!;
    });
    expect(document.body.querySelector('[aria-checked="true"]')).toBeNull();
    expect(sentTo("mcp/servers/agents")).toEqual([]);
    await act(async () => artist.click());
    await vi.waitFor(() =>
      expect(sentTo("mcp/servers/agents")).toEqual([["mcp/servers/agents", "original"]]),
    );
    expect(await requestInput("mcp/servers/agents")).toEqual({
      id: server.id,
      allBots: false,
      botIds: ["bot"],
    });
  } finally {
    await view.cleanup();
  }
});

it("removes a connector in the Space of the overlay", async () => {
  const view = await mount(<PluginsOverlay onClose={() => {}} />);
  try {
    await vi.waitFor(() => button("1 connected"));
    await act(async () => button("1 connected").click());
    await act(async () => button("Remove").click());
    await vi.waitFor(() =>
      expect(sentTo("capabilities/remove")).toEqual([["capabilities/remove", "space-x"]]),
    );
  } finally {
    await view.cleanup();
  }
});

it("searches the catalog by domain in the Space of the overlay", async () => {
  function Harness() {
    return <DomainSearch state={useDomainSearch()} onBack={() => {}} onPick={() => {}} />;
  }
  const view = await mount(<Harness />);
  try {
    const input = view.host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "example.test",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => button("Search").click());
    await vi.waitFor(() => expect(sent).toEqual([["capabilities/catalogSearch", "space-x"]]));
  } finally {
    await view.cleanup();
  }
});

it("resolves connector sharing organization via me.spaceId when bound to the default Space", async () => {
  responses["connections/catalog"] = [
    {
      connectorId: "conn-1",
      slug: "calendar",
      name: "Calendar",
      description: "Events",
      logo: null,
      categories: [],
      authSchemes: [],
    },
  ];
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
  let view = await mount(<PluginsOverlay onClose={() => {}} />, {
    spaceId: null,
    userId: "user-1",
  });
  try {
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(organizationsQuery("user-1").queryKey)).toBeDefined(),
    );
    await vi.waitFor(() => {
      expect(sent).toContainEqual(["me", null]);
      expect(view.client.isFetching()).toBe(0);
    });
    await vi.waitFor(() => button("Add Calendar"));
    await act(async () => button("Add Calendar").click());
    await vi.waitFor(() =>
      expect(sentTo("connections/begin")).toEqual([["connections/begin", null]]),
    );
    expect(document.body.textContent).not.toContain("Org Y");
    expect(document.body.textContent).not.toContain("Org Default");
  } finally {
    await view.cleanup();
  }

  sent = [];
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
  view = await mount(<PluginsOverlay onClose={() => {}} />, { spaceId: null, userId: "user-1" });
  try {
    await vi.waitFor(() =>
      expect(queryClient.getQueryData(organizationsQuery("user-1").queryKey)).toBeDefined(),
    );
    await vi.waitFor(() => {
      expect(sent).toContainEqual(["me", null]);
      expect(view.client.isFetching()).toBe(0);
    });
    await vi.waitFor(() => button("Add Calendar"));
    await act(async () => button("Add Calendar").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Available to"));
    expect(sentTo("connections/begin")).toEqual([]);
  } finally {
    await view.cleanup();
  }
});
