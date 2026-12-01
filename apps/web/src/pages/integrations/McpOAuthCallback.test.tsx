// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

const complete = vi.hoisted(() => vi.fn());

vi.mock("../../lib/query/rpc", () => ({
  rpc: { mcp: { oauth: { complete: (input: unknown) => complete(input) } } },
  createSpaceRpc: (spaceId: string | null) => ({
    mcp: { oauth: { complete: (input: unknown) => complete(input, spaceId) } },
  }),
}));
vi.mock("../../lib/integrations/mcp-connect", () => ({ MCP_OAUTH_CHANNEL: "mcp-oauth" }));
vi.mock("@lingui/react/macro", () => ({
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: (strings: TemplateStringsArray) => strings.join("") }),
}));
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
}));

import {
  readStoredMcpOAuthSession,
  writeStoredMcpOAuthSession,
} from "../../lib/integrations/mcp-oauth-channel";
import { McpOAuthCallbackPage } from "./McpOAuthCallback";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  complete.mockReset();
});

async function renderCallback(url: string) {
  const container = document.createElement("div");
  await act(async () => {
    createRoot(container).render(
      <MemoryRouter initialEntries={[url]}>
        <McpOAuthCallbackPage />
      </MemoryRouter>,
    );
  });
  return container;
}

function storeSession(
  state: string,
  overrides: Partial<{
    spaceId: string;
    expectedIssuer: string;
    issRequired: boolean;
    expiresAt: number;
  }> = {},
) {
  const spaceId = overrides.spaceId ?? "space_a";
  const expectedIssuer = overrides.expectedIssuer ?? "https://auth.example.test";
  const issRequired = overrides.issRequired ?? true;
  const expiresAt = overrides.expiresAt ?? Date.now() + 60_000;
  writeStoredMcpOAuthSession("mcp-oauth", state, {
    spaceId,
    expectedIssuer,
    issRequired,
    expiresAt,
  });
  return {
    space: localStorage.getItem(`mcp-oauth:${state}`),
    expectation: localStorage.getItem(`mcp-oauth:expect:${state}`),
  };
}

it("finishes a sign-in in the Space that began it, whichever Space another tab selected", async () => {
  complete.mockResolvedValue({ ok: true });
  storeSession("session-1", { issRequired: false });
  // Raw Space ID stays under `mcp-oauth:<state>` for rollback compatibility with previous builds.
  expect(localStorage.getItem("mcp-oauth:session-1")).toBe("space_a");
  expect(readStoredMcpOAuthSession("mcp-oauth", "session-1")).toMatchObject({
    spaceId: "space_a",
    expectedIssuer: "https://auth.example.test",
    issRequired: false,
  });
  await renderCallback("/mcp/oauth/callback?code=code-1&state=session-1");
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "session-1", code: "code-1", state: "session-1" },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
  expect(localStorage.getItem("mcp-oauth:expect:session-1")).toBeNull();
});

it("forwards matching decoded iss to mcp.oauth.complete", async () => {
  complete.mockResolvedValue({ ok: true });
  storeSession("session-1");
  await renderCallback(
    "/mcp/oauth/callback?code=code-1&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  );
  expect(complete).toHaveBeenCalledWith(
    {
      sessionId: "session-1",
      code: "code-1",
      state: "session-1",
      iss: "https://auth.example.test",
    },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
  expect(localStorage.getItem("mcp-oauth:expect:session-1")).toBeNull();
});

it.each([
  [
    "mismatched iss on code",
    "/mcp/oauth/callback?code=code-1&state=session-1&iss=https%3A%2F%2Fevil.example.test",
  ],
  [
    "trailing-slash iss mismatch on code",
    "/mcp/oauth/callback?code=code-1&state=session-1&iss=https%3A%2F%2Fauth.example.test%2F",
  ],
  ["missing required iss on code", "/mcp/oauth/callback?code=code-1&state=session-1"],
  [
    "duplicate iss on code",
    "/mcp/oauth/callback?code=code-1&state=session-1&iss=https%3A%2F%2Fauth.example.test&iss=https%3A%2F%2Fevil.example.test",
  ],
  [
    "whitespace-padded state on code",
    "/mcp/oauth/callback?code=code-1&state=%20session-1%20&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "simultaneous code and error",
    "/mcp/oauth/callback?code=code-1&error=access_denied&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "code with empty error parameter",
    "/mcp/oauth/callback?code=code-1&error=&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "code with whitespace error parameter",
    "/mcp/oauth/callback?code=code-1&error=%20&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "error with whitespace code parameter",
    "/mcp/oauth/callback?code=%20&error=access_denied&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "code with error_description parameter",
    "/mcp/oauth/callback?code=code-1&error_description=Spoofed&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
])("rejects %s without calling complete or aborting the stored session", async (_label, url) => {
  const stored = storeSession("session-1");
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(url);
    expect(complete).not.toHaveBeenCalled();
    expect(localStorage.getItem("mcp-oauth:session-1")).toBe(stored.space);
    expect(localStorage.getItem("mcp-oauth:expect:session-1")).toBe(stored.expectation);
    expect(broadcasts).toEqual([]);
    expect(container.textContent).toContain("OAuth authorization could not be verified.");
  } finally {
    listener.close();
  }
});

it("refuses a code callback without a local expectation without calling complete or broadcasting failure", async () => {
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(
      "/mcp/oauth/callback?code=code-1&state=session-missing&iss=https%3A%2F%2Fauth.example.test",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
    expect(container.textContent).toContain("OAuth authorization could not be verified.");
  } finally {
    listener.close();
  }
});

it("rejects and prunes an expired local expectation on both code and error callbacks", async () => {
  storeSession("session-expired", { expiresAt: Date.now() - 1 });
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(
      "/mcp/oauth/callback?code=code-1&state=session-expired&iss=https%3A%2F%2Fauth.example.test",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
    expect(localStorage.getItem("mcp-oauth:session-expired")).toBeNull();
    expect(localStorage.getItem("mcp-oauth:expect:session-expired")).toBeNull();
    expect(container.textContent).toContain("OAuth authorization could not be verified.");

    storeSession("session-expired-err", { expiresAt: Date.now() - 1 });
    const errContainer = await renderCallback(
      "/mcp/oauth/callback?error=server_error&error_description=Spoofed+error&state=session-expired-err&iss=https%3A%2F%2Fauth.example.test",
    );
    expect(errContainer.textContent).not.toContain("Spoofed error");
    expect(errContainer.textContent).toContain("OAuth authorization could not be verified.");
    expect(localStorage.getItem("mcp-oauth:session-expired-err")).toBeNull();
    expect(localStorage.getItem("mcp-oauth:expect:session-expired-err")).toBeNull();
    expect(broadcasts).toEqual([]);
  } finally {
    listener.close();
  }
});

it.each([
  [
    "unknown state",
    "/mcp/oauth/callback?error=server_error&error_description=Spoofed+error&state=unknown&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "mismatched iss",
    "/mcp/oauth/callback?error=server_error&error_description=Spoofed+error&state=session-1&iss=https%3A%2F%2Fevil.example.test",
  ],
  [
    "missing required iss",
    "/mcp/oauth/callback?error=access_denied&error_description=Spoofed+error&state=session-1",
  ],
  [
    "duplicate iss",
    "/mcp/oauth/callback?error=server_error&error_description=Spoofed+error&state=session-1&iss=https%3A%2F%2Fauth.example.test&iss=https%3A%2F%2Fevil.example.test",
  ],
  [
    "duplicate error",
    "/mcp/oauth/callback?error=server_error&error=access_denied&error_description=Spoofed+error&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "duplicate error_description",
    "/mcp/oauth/callback?error=server_error&error_description=Spoofed+error&error_description=Second&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
  [
    "whitespace error with error_description",
    "/mcp/oauth/callback?error=%20&error_description=Spoofed+error&state=session-1&iss=https%3A%2F%2Fauth.example.test",
  ],
])(
  "does not display spoofed error_description or abort session on error callback with %s",
  async (_label, url) => {
    const stored = storeSession("session-1");
    const broadcasts: unknown[] = [];
    const listener = new BroadcastChannel("mcp-oauth");
    listener.onmessage = (event) => broadcasts.push(event.data);
    try {
      const container = await renderCallback(url);
      expect(container.textContent).not.toContain("Spoofed error");
      expect(container.textContent).toContain("OAuth authorization could not be verified.");
      expect(localStorage.getItem("mcp-oauth:session-1")).toBe(stored.space);
      expect(localStorage.getItem("mcp-oauth:expect:session-1")).toBe(stored.expectation);
      expect(broadcasts).toEqual([]);
    } finally {
      listener.close();
    }
  },
);

it("displays error_description and broadcasts failure once state and iss are verified", async () => {
  storeSession("session-1");
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(
      "/mcp/oauth/callback?error=server_error&error_description=Provider+refused&state=session-1&iss=https%3A%2F%2Fauth.example.test",
    );
    expect(container.textContent).toContain("Provider refused");
    expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
    expect(localStorage.getItem("mcp-oauth:expect:session-1")).toBeNull();
    await vi.waitFor(() =>
      expect(broadcasts).toEqual([
        { type: "mcp-oauth-failed", sessionId: "session-1", message: "Provider refused" },
      ]),
    );
  } finally {
    listener.close();
  }
});

it("completes a pre-deploy plain Space ID session on return with or without iss, and for personal Space", async () => {
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem("mcp-oauth:legacy-no-iss", "space_a");
  await renderCallback("/mcp/oauth/callback?code=code-1&state=legacy-no-iss");
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "legacy-no-iss", code: "code-1", state: "legacy-no-iss" },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:legacy-no-iss")).toBeNull();

  complete.mockReset();
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem("mcp-oauth:legacy-with-iss", "space_b");
  await renderCallback(
    "/mcp/oauth/callback?code=code-2&state=legacy-with-iss&iss=https%3A%2F%2Fauth.example.test",
  );
  expect(complete).toHaveBeenCalledWith(
    {
      sessionId: "legacy-with-iss",
      code: "code-2",
      state: "legacy-with-iss",
      iss: "https://auth.example.test",
    },
    "space_b",
  );
  expect(localStorage.getItem("mcp-oauth:legacy-with-iss")).toBeNull();

  complete.mockReset();
  complete.mockResolvedValue({ ok: true });
  // Pre-deploy personal-Space sign-ins stored `""` (`spaceId ?? ""`).
  localStorage.setItem("mcp-oauth:legacy-personal", "");
  await renderCallback("/mcp/oauth/callback?code=code-3&state=legacy-personal");
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "legacy-personal", code: "code-3", state: "legacy-personal" },
    null,
  );
  expect(localStorage.getItem("mcp-oauth:legacy-personal")).toBeNull();
});

it("handles a pre-deploy plain Space ID error callback and still rejects malformed callbacks", async () => {
  localStorage.setItem("mcp-oauth:legacy-bad", "space_a");
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const mixed = await renderCallback(
      "/mcp/oauth/callback?code=code-1&error=access_denied&state=legacy-bad",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(localStorage.getItem("mcp-oauth:legacy-bad")).toBe("space_a");
    expect(broadcasts).toEqual([]);
    expect(mixed.textContent).toContain("OAuth authorization could not be verified.");

    const dupIss = await renderCallback(
      "/mcp/oauth/callback?code=code-1&state=legacy-bad&iss=https%3A%2F%2Fa.test&iss=https%3A%2F%2Fb.test",
    );
    expect(complete).not.toHaveBeenCalled();
    expect(localStorage.getItem("mcp-oauth:legacy-bad")).toBe("space_a");
    expect(broadcasts).toEqual([]);
    expect(dupIss.textContent).toContain("OAuth authorization could not be verified.");

    const refused = await renderCallback(
      "/mcp/oauth/callback?error=access_denied&error_description=User+denied&state=legacy-bad",
    );
    expect(refused.textContent).toContain("User denied");
    expect(localStorage.getItem("mcp-oauth:legacy-bad")).toBeNull();
    await vi.waitFor(() =>
      expect(broadcasts).toEqual([
        { type: "mcp-oauth-failed", sessionId: "legacy-bad", message: "User denied" },
      ]),
    );
  } finally {
    listener.close();
  }
});

it.each([
  ["corrupt JSON in space key", "mcp-oauth:bad-stored", "{bad-json"],
  ["whitespace value in space key", "mcp-oauth:bad-stored", "space a"],
  ["corrupt JSON in expectation key", "mcp-oauth:expect:bad-stored", "{bad-json"],
  [
    "incomplete JSON in expectation key",
    "mcp-oauth:expect:bad-stored",
    JSON.stringify({ expectedIssuer: "https://auth.example.test" }),
  ],
])("rejects and prunes %s", async (_label, key, raw) => {
  localStorage.setItem("mcp-oauth:bad-stored", "space_a");
  localStorage.setItem(key, raw);
  const container = await renderCallback("/mcp/oauth/callback?code=code-1&state=bad-stored");
  expect(complete).not.toHaveBeenCalled();
  expect(localStorage.getItem("mcp-oauth:bad-stored")).toBeNull();
  expect(localStorage.getItem("mcp-oauth:expect:bad-stored")).toBeNull();
  expect(container.textContent).toContain("OAuth authorization could not be verified.");
});
