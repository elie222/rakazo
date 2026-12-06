// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { MessageBlock, ThreadMessage } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OutgoingDraftCard } from "./OutgoingDraftCard";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.load("en", {});
  i18n.activate("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const draft = {
  kind: "ask",
  text: "Send this email?",
  status: "answered",
  answer: "deny",
  actions: [
    { id: "allow", label: "Send" },
    { id: "deny", label: "Discard" },
  ],
  outgoingDraft: {
    source: "Mail",
    values: { kind: "email", to: "lee@example.com", subject: "Lunch", body: "Noon?" },
    keys: { to: "to", subject: "subject", body: "body" },
  },
} satisfies Extract<MessageBlock, { kind: "ask" }>;

async function render(block: Extract<MessageBlock, { kind: "ask" }>) {
  const message = { id: "message-1", runId: "run-1", blocks: [block] } as unknown as ThreadMessage;
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={new QueryClient()}>
          <OutgoingDraftCard
            block={block}
            message={message}
            target={{ kind: "bot", botId: "bot-1" } as never}
            canAnswer
          />
        </QueryClientProvider>
      </I18nProvider>,
    ),
  );
}

it("says a draft closed by the person's typed message was closed by it, not discarded", async () => {
  await render({ ...draft, superseded: true });
  expect(container.textContent).toContain("Closed by your new message");
  expect(container.textContent).not.toContain("Discarded");
});

it("still says Discarded for a draft the person discarded", async () => {
  await render(draft);
  expect(container.textContent).toContain("Discarded");
});
