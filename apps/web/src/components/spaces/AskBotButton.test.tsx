// @vitest-environment ctrl-dom

import { chatThreadKey, composerDraftKey } from "@rakazo/core";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readComposerDraft, writeComposerDraft } from "../../lib/composer/composer-draft";
import { AskBotButton } from "./AskBotButton";

function makeBot(id: string, name: string, archivedAt: string | null = null) {
  return {
    id,
    name,
    color: "#3b82f6",
    archivedAt,
    threadId: `thread-${id}`,
  };
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}</output>;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("renders nothing when there are no active bots", () => {
  act(() => {
    root.render(
      <MemoryRouter initialEntries={["/app/board"]}>
        <AskBotButton
          bots={[makeBot("bot-1", "Archived", "2026-12-01T00:00:00.000Z")]}
          prompt="Create a ticket for "
        />
      </MemoryRouter>,
    );
  });
  expect(container.querySelector("button")).toBeNull();
});

it("prefills the composer draft and opens the bot chat when one bot exists", () => {
  const bot = makeBot("bot-1", "Helper");
  act(() => {
    root.render(
      <MemoryRouter initialEntries={["/app/board"]}>
        <AskBotButton bots={[bot]} prompt="Create a ticket for " />
        <LocationProbe />
      </MemoryRouter>,
    );
  });

  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("Ask a bot");
  act(() => button.click());

  expect(container.querySelector('[data-testid="location"]')?.textContent).toBe("/app/bot-1");
  const draftKey = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
  expect(readComposerDraft(draftKey)).toBe("Create a ticket for ");
});

it("appends to an existing unsaved draft instead of overwriting it", () => {
  const bot = makeBot("bot-1", "Helper");
  const draftKey = chatThreadKey(composerDraftKey({ botId: bot.id }), bot.threadId);
  writeComposerDraft(draftKey, "Existing note");

  act(() => {
    root.render(
      <MemoryRouter initialEntries={["/app/board"]}>
        <AskBotButton bots={[bot]} prompt="Create a ticket for " />
      </MemoryRouter>,
    );
  });

  act(() => container.querySelector("button")!.click());
  expect(readComposerDraft(draftKey)).toBe("Existing note Create a ticket for ");
});
