// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { emptyRoutineDraftState, emptyWatchDraft } from "../../../lib/routines/routine-draft";
import { AddTriggerMenu } from "./add-trigger-menu";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it.each([
  ["When something changes", { watch: emptyWatchDraft() }],
  ["Email", { emailSenders: "owner" }],
  ["Slack message", { messageProvider: "slack" }],
  ["Microsoft Teams message", { messageProvider: "teams" }],
  ["Git event", { githubEnabled: true }],
  ["Webhook", { webhookEnabled: true }],
  ["Bot event", { spaceEvents: [{ botId: "", topic: "", where: {}, field: "", values: "" }] }],
])(
  "turns Use my computer off when %s is added, since the server refuses it then",
  async (label, added) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const draft = { ...emptyRoutineDraftState(), useComputer: true };
    const onChange = vi.fn();
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () =>
      root.render(
        <AddTriggerMenu
          draft={draft}
          onChange={onChange}
          fieldId="routine"
          messageProviders={["slack", "teams"]}
          emailAvailable
          eventsAvailable
          webhookConfigured
          onEnsureWebhook={async () => undefined}
        />,
      ),
    );
    const button = [...document.querySelectorAll("button")].find((node) =>
      node.textContent?.includes("Add trigger"),
    )!;
    await act(async () => button.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) =>
      node.textContent?.includes(label),
    )!;
    await act(async () => item.click());
    expect(onChange).toHaveBeenCalledWith({ ...draft, ...added, useComputer: false });
    await act(async () => root.unmount());
  },
);

it("offers one disabled chat message trigger when no chat app is enabled", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <AddTriggerMenu
        draft={emptyRoutineDraftState()}
        onChange={vi.fn()}
        fieldId="routine"
        messageProviders={[]}
        emailAvailable
        eventsAvailable={false}
        webhookConfigured
        onEnsureWebhook={async () => undefined}
      />,
    ),
  );
  const button = [...document.querySelectorAll("button")].find((node) =>
    node.textContent?.includes("Add trigger"),
  )!;
  await act(async () => button.click());
  const messageItems = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter(
    (node) => node.textContent?.includes("message"),
  );
  expect(messageItems.map((node) => node.textContent)).toEqual(["Chat message"]);
  expect(messageItems[0]?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => root.unmount());
});
