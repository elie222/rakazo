// @vitest-environment jsdom
import type { Bot, ThreadSnapshot } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTranscriptView } from "./use-transcript-view";

const bot = { id: "bot-a", name: "Ada", color: "primary" } as unknown as Bot;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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

async function offersStop(status: string | null) {
  const run = status
    ? { id: "run-1", botId: bot.id, status, trigger: "user", createdAt: new Date().toISOString() }
    : null;
  const snapshot = {
    threadId: "thread-1",
    botId: bot.id,
    olderCursor: null,
    messages: [],
    run,
    activeRuns: run ? [run] : [],
  } as unknown as ThreadSnapshot;
  let running: boolean | undefined;
  function Probe() {
    running = useTranscriptView({
      snapshot,
      inGroup: false,
      groupId: undefined,
      active: bot,
      activeGroup: undefined,
      bots: [bot],
      archivedBots: [],
      meId: "user-a",
    }).composerRunning;
    return null;
  }
  await act(async () => root.render(<Probe />));
  return running;
}

it("offers the menu's Stop while the open chat's run waits on a card, as while it works", async () => {
  expect(await offersStop("waiting_input")).toBe(true);
  expect(await offersStop("running")).toBe(true);
  expect(await offersStop(null)).toBe(false);
});
