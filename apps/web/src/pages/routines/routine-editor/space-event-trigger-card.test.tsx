// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SpaceEventTriggerCard } from "./space-event-trigger-card";

const trigger = { botId: "b1", topic: "server.disk.measured", where: {}, field: "", values: "" };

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

it("says a saved trigger's bot was archived once the bot is no longer a source", async () => {
  await act(async () =>
    root.render(
      <SpaceEventTriggerCard
        trigger={trigger}
        sources={[{ botId: "b2", name: "Reporter", prefix: null, topics: [] }]}
        onChange={vi.fn()}
        onRemove={vi.fn()}
      />,
    ),
  );
  expect(container.textContent).toContain("This bot was archived, so it sends no events.");
});
