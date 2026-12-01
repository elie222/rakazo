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

it("finishes a sign-in in the Space that began it, whichever Space another tab selected", async () => {
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem("mcp-oauth:session-1", "space_a");
  await renderCallback("/mcp/oauth/callback?code=code-1&state=session-1");
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "session-1", code: "code-1", state: "session-1" },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
});

it("forwards matching decoded iss to mcp.oauth.complete", async () => {
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem(
    "mcp-oauth:session-1",
    JSON.stringify({
      spaceId: "space_a",
      expectedIssuer: "https://auth.example.test",
      issRequired: true,
    }),
  );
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
])("rejects %s without calling complete or aborting the stored session", async (_label, url) => {
  const stored = JSON.stringify({
    spaceId: "space_a",
    expectedIssuer: "https://auth.example.test",
    issRequired: true,
  });
  localStorage.setItem("mcp-oauth:session-1", stored);
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(url);
    expect(complete).not.toHaveBeenCalled();
    expect(localStorage.getItem("mcp-oauth:session-1")).toBe(stored);
    expect(broadcasts).toEqual([]);
    expect(container.textContent).toContain("OAuth authorization could not be verified.");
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
])(
  "does not display spoofed error_description or abort session on error callback with %s",
  async (_label, url) => {
    const stored = JSON.stringify({
      spaceId: "space_a",
      expectedIssuer: "https://auth.example.test",
      issRequired: true,
    });
    localStorage.setItem("mcp-oauth:session-1", stored);
    const broadcasts: unknown[] = [];
    const listener = new BroadcastChannel("mcp-oauth");
    listener.onmessage = (event) => broadcasts.push(event.data);
    try {
      const container = await renderCallback(url);
      expect(container.textContent).not.toContain("Spoofed error");
      expect(container.textContent).toContain("OAuth authorization could not be verified.");
      expect(localStorage.getItem("mcp-oauth:session-1")).toBe(stored);
      expect(broadcasts).toEqual([]);
    } finally {
      listener.close();
    }
  },
);

it("displays error_description and broadcasts failure once state and iss are verified", async () => {
  localStorage.setItem(
    "mcp-oauth:session-1",
    JSON.stringify({
      spaceId: "space_a",
      expectedIssuer: "https://auth.example.test",
      issRequired: true,
    }),
  );
  const broadcasts: unknown[] = [];
  const listener = new BroadcastChannel("mcp-oauth");
  listener.onmessage = (event) => broadcasts.push(event.data);
  try {
    const container = await renderCallback(
      "/mcp/oauth/callback?error=server_error&error_description=Provider+refused&state=session-1&iss=https%3A%2F%2Fauth.example.test",
    );
    expect(container.textContent).toContain("Provider refused");
    expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
    await vi.waitFor(() =>
      expect(broadcasts).toEqual([
        { type: "mcp-oauth-failed", sessionId: "session-1", message: "Provider refused" },
      ]),
    );
  } finally {
    listener.close();
  }
});
