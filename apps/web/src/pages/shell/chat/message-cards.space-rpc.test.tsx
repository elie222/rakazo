// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpaceRpcProvider } from "../../../lib/query/space-rpc";
import { AppConnectCard } from "./message-cards";

/** Each request as `[procedure, the Space its header names]`. */
let sent: Array<[string, string | null]>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Another tab has moved to Space Y since this one opened a chat in Space X.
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
      return Response.json({
        json: {
          "connections/list": [{ id: "shared-connection", status: "error", manageable: true }],
          "connections/begin": { connectionId: "connection", authorizationUrl: null },
          "connections/reconnectOrganization": {
            connectionId: "connection",
            authorizationUrl: null,
          },
          "connections/complete": { status: "connected" },
          "onboarding/appConnected": { ok: true },
        }[procedure],
      });
    }),
  );
});

afterEach(() => {
  localStorage.clear();
});

it.each([
  { shared: undefined, button: "Connect", requests: [] as [string, string][] },
  {
    shared: "shared-connection",
    button: "Reconnect",
    requests: [["connections/list", "space-x"]],
  },
])(
  "connects a card in the Space of its chat, not the one another tab selected ($button)",
  async ({ shared, button, requests }) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <SpaceRpcProvider spaceId="space-x">
            <AppConnectCard
              botId="bot"
              threadId="chat"
              block={{
                kind: "app_connect",
                organizationConnectionId: shared,
                connectorId: "fixture",
                provider: "mail",
                name: "Mail",
                description: "",
                logo: null,
                status: "pending",
              }}
            />
          </SpaceRpcProvider>,
        ),
      );
      // Reconnect appears once the organization's shared connections have loaded.
      await act(async () => {
        await vi.waitFor(() => expect(host.querySelector("button")?.textContent).toBe(button));
      });
      await act(async () => host.querySelector("button")?.click());
      await vi.waitFor(() => expect(host.textContent).toContain("Connected"));

      expect(sent).toEqual([
        ...requests,
        [shared ? "connections/reconnectOrganization" : "connections/begin", "space-x"],
        ["connections/complete", "space-x"],
        ["onboarding/appConnected", "space-x"],
      ]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);
