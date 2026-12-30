// @vitest-environment ctrl-dom

import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryUserProvider, queryClient } from "../../lib/query/query";
import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { organizationsQuery } from "../../lib/spaces/organizations";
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

const responses: Record<string, unknown> = {
  "connections/catalog": [],
  "connections/list": [],
  "connections/begin": { connectionId: "conn-id", authorizationUrl: null },
  "connections/complete": { status: "connected" },
  "capabilities/list": [source],
  "capabilities/sourcePresets": [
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
      return Response.json({ json: responses[procedure] ?? null });
    }),
  );
});

afterEach(() => {
  localStorage.clear();
  queryClient.clear();
  responses["connections/catalog"] = [];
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
