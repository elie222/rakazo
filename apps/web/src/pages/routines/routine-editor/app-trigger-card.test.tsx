// @vitest-environment ctrl-dom
import { act, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppTriggerDraft } from "../../../lib/routines/routine-draft";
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

it("shows human labels in closed selects and surfaces unconnected apps in the App picker", () => {
  const onConnectApps = vi.fn();
  const connect = vi.fn(async () => undefined);
  const loadTriggers = vi.fn();

  act(() =>
    root.render(
      <AppTriggerCard
        idPrefix="test"
        value={{
          provider: "composio",
          app: "github",
          event: "GITHUB_COMMIT_EVENT",
          accountId: "acc-1",
        }}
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
              label: "GitHub (acme)",
            },
          ],
          dynamicTriggers: {
            "composio:github": [
              {
                app: "github",
                event: "GITHUB_COMMIT_EVENT",
                label: "New Commit",
              },
            ],
          },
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
  // Closed triggers render human labels, never raw IDs or event slugs.
  const accountTrigger = container.querySelector<HTMLElement>("#test-account");
  const eventTrigger = container.querySelector<HTMLElement>("#test-event");
  expect(accountTrigger?.textContent).toContain("GitHub (acme)");
  expect(accountTrigger?.textContent).not.toContain("acc-1");
  expect(eventTrigger?.textContent).toContain("New Commit");
  expect(eventTrigger?.textContent).not.toContain("GITHUB_COMMIT_EVENT");

  // No standalone chip buttons below the form.
  const chipButtons = [...container.querySelectorAll("button")].filter((b) =>
    b.textContent?.startsWith("Connect "),
  );
  expect(chipButtons).toHaveLength(0);

  // Opening the App picker reveals unconnected apps (hiding already-connected GitHub).
  act(() => accountTrigger!.click());
  const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
  const optionLabels = options.map((el) => el.querySelector("span > span")?.textContent?.trim());
  expect(optionLabels).toContain("GitHub (acme)");
  expect(optionLabels).toContain("Gmail");
  expect(optionLabels).toContain("Slack");
  expect(optionLabels).toContain("Notion");
  expect(optionLabels).toContain("Sentry");
  expect(optionLabels).toContain("More apps…");
  expect(optionLabels).not.toContain("GitHub");

  const slackOption = options.find(
    (el) => el.querySelector("span > span")?.textContent?.trim() === "Slack",
  );
  act(() => slackOption!.click());
  expect(onConnectApps).toHaveBeenCalledOnce();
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

it("keeps a decimal as typed in a number setting and hands up a number", () => {
  let saved: AppTriggerDraft | undefined;
  function Editor() {
    const [value, setValue] = useState<AppTriggerDraft>({
      provider: "composio",
      app: "github",
      event: "GITHUB_COMMIT_EVENT",
      accountId: "acc-1",
    });
    saved = value;
    return (
      <AppTriggerCard
        idPrefix="test"
        value={value}
        catalog={{
          providers: [],
          accounts: [
            {
              id: "acc-1",
              provider: "composio",
              app: "github",
              externalAccountId: "ca_gh",
              label: "GitHub (acme)",
            },
          ],
          dynamicTriggers: {
            "composio:github": [
              {
                app: "github",
                event: "GITHUB_COMMIT_EVENT",
                label: "New Commit",
                configSchema: { properties: { threshold: { type: "number" } } },
              },
            ],
          },
          loadingTriggers: {},
          connecting: null,
          error: null,
          connect: vi.fn(async () => undefined),
          loadTriggers: vi.fn(),
        }}
        onChange={setValue}
        onRemove={vi.fn()}
      />
    );
  }
  act(() => root.render(<Editor />));

  const input = container.querySelector<HTMLInputElement>("#test-cfg-threshold")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  const type = (text: string) =>
    act(() => {
      setValue.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  // A test DOM drops a trailing dot, so typing starts at "1.0".
  type("1.0");
  type(`${input.value}5`);

  expect(input.value).toBe("1.05");
  expect(saved?.config).toEqual({ threshold: 1.05 });
});
