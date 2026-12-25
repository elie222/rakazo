// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes, useSearchParams } from "react-router-dom";
import { expect, it, vi } from "vitest";

const complete = vi.hoisted(() => vi.fn());
const selectedSpaceId = vi.hoisted(() => vi.fn(() => "space_a"));

vi.mock("../../lib/query/rpc", () => ({
  selectedSpaceId,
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

import { readShellOverlay } from "../shell/shell-overlay-url";
import { McpOAuthCallbackPage } from "./McpOAuthCallback";

it("finishes a sign-in in the Space that began it, whichever Space another tab selected", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  complete.mockResolvedValue({ ok: true });
  localStorage.setItem("mcp-oauth:session-1", "space_a");
  sessionStorage.setItem("mcp-oauth:session-1:access", "server-1");
  let overlay: ReturnType<typeof readShellOverlay> = null;
  function Destination() {
    const [params] = useSearchParams();
    overlay = readShellOverlay(params);
    return null;
  }
  await act(async () => {
    createRoot(document.createElement("div")).render(
      <MemoryRouter initialEntries={["/mcp/oauth/callback?code=code-1&state=session-1"]}>
        <McpOAuthCallbackPage />
        <Destination />
      </MemoryRouter>,
    );
  });
  expect(complete).toHaveBeenCalledWith(
    { sessionId: "session-1", code: "code-1", state: "session-1" },
    "space_a",
  );
  expect(localStorage.getItem("mcp-oauth:session-1")).toBeNull();
  expect(overlay).toEqual({ kind: "mcp", accessServerId: "server-1", spaceId: "space_a" });
  expect(sessionStorage.getItem("mcp-oauth:session-1:access")).toBeNull();
});

it.each(["space_a", "space_b"])(
  "returns a cancelled full-tab sign-in to its own Space while %s is selected",
  async (selected) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    complete.mockClear();
    localStorage.setItem("mcp-oauth:cancel", "space_a");
    sessionStorage.setItem("mcp-oauth:cancel:access", "server-1");
    const host = document.createElement("div");
    const root = createRoot(host);
    let overlay: ReturnType<typeof readShellOverlay> = null;
    function Destination() {
      const [params] = useSearchParams();
      overlay = readShellOverlay(params);
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <MemoryRouter initialEntries={["/mcp/oauth/callback?error=access_denied&state=cancel"]}>
            <Routes>
              <Route path="/mcp/oauth/callback" element={<McpOAuthCallbackPage />} />
              <Route path="/app" element={<Destination />} />
            </Routes>
          </MemoryRouter>,
        ),
      );
      expect(complete).not.toHaveBeenCalled();
      expect(localStorage.getItem("mcp-oauth:cancel")).toBeNull();
      expect(sessionStorage.getItem("mcp-oauth:cancel:access")).toBeNull();
      selectedSpaceId.mockReturnValueOnce(selected);
      await act(async () => host.querySelector("button")!.click());
      expect(overlay).toEqual(
        selected === "space_a"
          ? { kind: "integrations" }
          : { kind: "mcp", accessServerId: "server-1", spaceId: "space_a" },
      );
    } finally {
      await act(async () => root.unmount());
    }
  },
);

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
