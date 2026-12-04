// @vitest-environment jsdom
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";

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
