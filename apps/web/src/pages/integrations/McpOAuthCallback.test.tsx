// @vitest-environment ctrl-dom
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

const complete = vi.hoisted(() => vi.fn());

vi.mock("../../lib/query/rpc", () => ({
  rpc: {
    mcp: {
      oauth: {
        sessionSpace: async () => "original-space",
        complete: (input: unknown) => complete(input),
      },
    },
  },
  createSpaceRpc: (spaceId: string | null) => ({
    mcp: { oauth: { complete: (input: unknown) => complete(input, spaceId) } },
  }),
}));
vi.mock("../../lib/integrations/mcp-connect", () => ({ MCP_OAUTH_CHANNEL: "mcp-oauth" }));
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
}));

import { McpOAuthCallbackPage } from "./McpOAuthCallback";

it("finishes a sign-in in the Space that began it, whichever Space another tab selected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem("mcp-oauth:session-1", "space_a");
  await act(async () => {
    createRoot(document.createElement("div")).render(
      <MemoryRouter initialEntries={["/mcp/oauth/callback?code=code-1&state=session-1"]}>
        <McpOAuthCallbackPage />
      </MemoryRouter>,
    );
  });
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "session-1", code: "code-1", state: "session-1" },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
});

it("finds the originating Space for an external browser and reports an unapplied card", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  complete.mockResolvedValue({ ok: true, cardError: "The selected inbox changed." });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/mcp/oauth/callback?code=code-2&state=session-2"]}>
          <McpOAuthCallbackPage />
        </MemoryRouter>,
      ),
    );
    expect(complete).toHaveBeenCalledWith(
      { sessionId: "session-2", code: "code-2", state: "session-2" },
      "original-space",
    );
    expect(host.textContent).toContain("The selected inbox changed.");
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers a manual return button when redirecting back to a native app", async () => {
  const replace = vi.fn();
  const assign = vi.fn();
  vi.stubGlobal("location", { ...window.location, replace, assign });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/mcp/oauth/callback?code=code-3&state=mobile-session-3"]}>
          <McpOAuthCallbackPage />
        </MemoryRouter>,
      ),
    );
    expect(replace).toHaveBeenCalledWith("rakazo://mcp-oauth?code=code-3&state=mobile-session-3");
    const button = host.querySelector("button");
    expect(button?.textContent).toBe("Return to Rakazo");
    await act(async () => button?.click());
    expect(assign).toHaveBeenCalledWith("rakazo://mcp-oauth?code=code-3&state=mobile-session-3");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
