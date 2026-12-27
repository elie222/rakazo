// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OutgoingDraftCard } from "./OutgoingDraftCard";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Block = ComponentProps<typeof OutgoingDraftCard>["block"];

async function menuOf(card: Pick<Block, "botRule" | "actions">, openSettings: () => void) {
  const block: Block = {
    kind: "ask",
    text: "Email",
    status: "pending",
    approvalEffectId: "effect-1",
    outgoingDraft: {
      source: "Email",
      keys: { to: "to", subject: "subject", body: "text" },
      values: { kind: "email", to: "sam@example.test", subject: "Handoff", body: "Hi" },
    },
    ...card,
  };
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <OutgoingDraftCard
          key={JSON.stringify(card)}
          block={block}
          canAnswer
          onAnswer={async () => undefined}
          onOpenApprovalSettings={openSettings}
        />
      </QueryClientProvider>,
    ),
  );
  const trigger = container.querySelector<HTMLElement>('[aria-label="More approval options"]');
  if (trigger) await act(async () => trigger.click());
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

it("opens the bot's rules from a card its own rule asked for, and changes no other card", async () => {
  const openSettings = vi.fn();
  const send = { id: "allow", label: "Send" };
  const always = { id: "always", label: "Allow recipients for this bot" };
  expect(await menuOf({ actions: [send] }, openSettings)).toEqual([]);
  const plain = await menuOf({ actions: [send, always] }, openSettings);
  expect(plain.map((item) => item.textContent)).toEqual(["Allow recipients for this bot"]);
  const asked = await menuOf({ actions: [send], botRule: true }, openSettings);
  expect(asked.map((item) => item.textContent)).toEqual(["Approval settings…"]);
  await act(async () => asked[0]!.click());
  expect(openSettings).toHaveBeenCalledTimes(1);
});
