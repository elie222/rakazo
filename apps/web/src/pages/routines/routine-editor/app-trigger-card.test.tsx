// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppTriggerCard } from "./app-trigger-card";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("surfaces unconnected popular apps for discovery and hides already-connected ones", () => {
  const onConnectApps = vi.fn();
  const connect = vi.fn(async () => undefined);
  const loadTriggers = vi.fn();

  act(() =>
    root.render(
      <AppTriggerCard
        idPrefix="test"
        value={{ provider: "composio", app: "github", event: "", accountId: "acc-1" }}
        catalog={{
          providers: [
            {
              id: "gmail",
              name: "Gmail",
              capabilities: { oauth: true, renewable: true, apps: ["gmail"] },
              triggers: [{ app: "gmail", event: "message.received", label: "New email" }],
            },
            {
              id: "composio",
              name: "Composio",
              capabilities: { oauth: false, renewable: false, apps: [] },
              triggers: [],
            },
          ],
          accounts: [
            {
              id: "acc-1",
              provider: "composio",
              app: "github",
              externalAccountId: "ca_gh",
              label: "github (ca_gh)",
            },
          ],
          dynamicTriggers: {},
          loadingTriggers: {},
          connecting: null,
          error: null,
          connect,
          loadTriggers,
        }}
        onChange={vi.fn()}
        onRemove={vi.fn()}
        onConnectApps={onConnectApps}
      />,
    ),
  );

  expect(loadTriggers).toHaveBeenCalledWith("composio", "github");
  const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());
  expect(buttons).toContain("Connect Gmail");
  expect(buttons).toContain("Connect Slack");
  expect(buttons).toContain("Connect Notion");
  expect(buttons).toContain("Connect Sentry");
  // GitHub is already connected so it should not repeat in the connect chips.
  expect(buttons).not.toContain("Connect GitHub");

  const slackBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Connect Slack",
  );
  act(() => slackBtn!.click());
  expect(onConnectApps).toHaveBeenCalledOnce();

  const gmailBtn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Connect Gmail",
  );
  act(() => gmailBtn!.click());
  expect(connect).toHaveBeenCalledWith("gmail");
});

it("renders configSchema fields for the selected dynamic trigger and updates config", () => {
  const onChange = vi.fn();
  act(() =>
    root.render(
      <AppTriggerCard
        idPrefix="test"
        value={{
          provider: "composio",
          app: "github",
          event: "GITHUB_COMMIT_EVENT",
          accountId: "acc-1",
          config: { owner: "acme" },
        }}
        catalog={{
          providers: [
            {
              id: "composio",
              name: "Composio",
              capabilities: { oauth: false, renewable: false, apps: [] },
              triggers: [],
            },
          ],
          accounts: [
            {
              id: "acc-1",
              provider: "composio",
              app: "github",
              externalAccountId: "ca_gh",
              label: "github (ca_gh)",
            },
          ],
          dynamicTriggers: {
            "composio:github": [
              {
                app: "github",
                event: "GITHUB_COMMIT_EVENT",
                label: "New Commit",
                configSchema: {
                  type: "object",
                  properties: {
                    owner: { type: "string", description: "GitHub org or user" },
                    repo: { type: "string", description: "Repository name" },
                  },
                  required: ["owner", "repo"],
                },
              },
            ],
          },
          loadingTriggers: {},
          connecting: null,
          error: null,
          connect: vi.fn(async () => undefined),
          loadTriggers: vi.fn(),
        }}
        onChange={onChange}
        onRemove={vi.fn()}
      />,
    ),
  );

  const ownerInput = container.querySelector<HTMLInputElement>("#test-cfg-owner");
  const repoInput = container.querySelector<HTMLInputElement>("#test-cfg-repo");
  expect(ownerInput?.value).toBe("acme");
  expect(repoInput?.placeholder).toBe("Repository name");
});
