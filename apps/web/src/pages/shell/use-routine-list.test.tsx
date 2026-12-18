// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { Bot } from "@rakazo/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { subscribeComposerOffer } from "../../lib/composer/composer-draft";
import { useRoutineList } from "./use-routine-list";

it("New routine hands the composer a starter and focuses it", async () => {
  const offers: string[] = [];
  const focusComposer = vi.fn();
  const startRoutine = vi.fn();
  const unsubscribe = subscribeComposerOffer("bot:b1", (text) => offers.push(text));
  function Probe() {
    const list = useRoutineList({
      active: { id: "b1" } as Bot,
      thread: { routinesBotId: "b1", routines: [] },
      focusComposer,
      startRoutine,
    } as unknown as Parameters<typeof useRoutineList>[0]);
    return <button type="button" onClick={list.onCreate} />;
  }
  i18n.load("en", {});
  i18n.activate("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <I18nProvider i18n={i18n}>
        <Probe />
      </I18nProvider>,
    ),
  );
  await act(async () => document.querySelector("button")?.click());
  unsubscribe();
  await act(async () => root.unmount());
  expect(offers).toEqual(["Set up a routine to "]);
  expect(focusComposer).toHaveBeenCalledOnce();
  expect(startRoutine).not.toHaveBeenCalled();
});
