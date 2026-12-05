// @vitest-environment jsdom

import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { ComposerMention } from "@rakazo/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MentionPicker } from "./composer-parts";

async function renderLabels(options: ComposerMention[]) {
  const i18n = setupI18n({ locale: "en", messages: { en: {} } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <I18nProvider i18n={i18n}>
          <MentionPicker
            listboxId="test-mentions"
            options={options}
            activeIndex={0}
            onPick={vi.fn()}
            onHighlight={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    return [...host.querySelectorAll('[role="option"]')].map((option) =>
      option.getAttribute("aria-label"),
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

it("adds the visible subtitle to the names of options that share a name", async () => {
  const bot = { kind: "bot", id: "bot-1", name: "Design", subtitle: "Bot" } as const;
  const group = { kind: "group", id: "group-1", name: "Design", subtitle: "Group" } as const;
  const routine = {
    kind: "routine",
    id: "routine-1",
    name: "Notes",
    subtitle: "Every day",
  } as const;
  const withoutSubtitle = { kind: "bot", id: "bot-2", name: "Planner" } as const;
  const uniqueBot = { kind: "bot", id: "bot-3", name: "Writer", subtitle: "Bot" } as const;
  const options: ComposerMention[] = [bot, group, routine, withoutSubtitle, uniqueBot];
  expect(await renderLabels(options)).toEqual([
    "@Design, Bot",
    "@Design, Group",
    "@Notes",
    "@Planner",
    "@Writer",
  ]);
});

it("names the kind of routines and connectors that share a name", async () => {
  const routine = { kind: "routine", id: "routine-1", name: "Sync" } as const;
  const connector = {
    kind: "connector",
    id: "connector-1",
    name: "Sync",
    subtitle: "Needs auth",
  } as const;
  expect(await renderLabels([routine, connector])).toEqual([
    "@Sync, Routine",
    "@Sync, Connector, Needs auth",
  ]);
});
