// @vitest-environment jsdom

import { i18n } from "@lingui/core";
import { COMPUTER_LOAD_HEARTBEAT_MS } from "@rakazo/core";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const GIB = 1024 ** 3;
const state = vi.hoisted(() => ({ data: undefined as unknown, mutate: vi.fn() }));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: state.data }),
  useMutation: () => ({ mutate: state.mutate }),
}));
vi.mock("../../../lib/query/query", () => ({
  useSpaceQueries: () => ({
    computer: { load: { queryOptions: (options: unknown) => options } },
  }),
}));
vi.mock("../../../lib/query/space-rpc", () => ({ useSpaceRpc: () => ({}) }));

import { computerLoadPreference } from "../../../lib/preferences/computer-load-preference";
import { ComputerLoadCaption, ComputerLoadLine } from "./computer-load-line";

let container: HTMLDivElement;
let root: Root;

async function render() {
  await act(async () => root.render(<ComputerLoadLine botId="bot-1" />));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  computerLoadPreference.set(true);
  state.data = undefined;
  state.mutate.mockClear();
  i18n.load("en", {});
  i18n.activate("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  computerLoadPreference.set(false);
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows CPU and memory as meters", async () => {
  state.data = { cpuPercent: 23, memUsedBytes: 3.1 * GIB, memTotalBytes: 8 * GIB };
  await render();
  const meters = [...container.querySelectorAll('[role="progressbar"]')];
  expect(meters.map((meter) => meter.getAttribute("aria-valuenow"))).toEqual(["23", "39"]);
  expect(meters.map((meter) => meter.getAttribute("aria-label"))).toEqual(["CPU", "RAM"]);
  expect(meters.map((meter) => meter.querySelector(".ms-auto")?.textContent)).toEqual([
    "23%",
    "3.1 of 8 GB",
  ]);
});

it("shows CPU and memory on one line in the header", async () => {
  state.data = { cpuPercent: 23, memUsedBytes: 3.1 * GIB, memTotalBytes: 8 * GIB };
  await act(async () => root.render(<ComputerLoadCaption botId="bot-1" />));
  expect(container.querySelector('[data-testid="computer-load-caption"]')?.textContent).toBe(
    "CPU 23%RAM 3.1 of 8 GB",
  );
});

it("shows nothing without a reading", async () => {
  await render();
  expect(container.querySelector('[data-testid="computer-load"]')).toBeNull();
});

it("tells the server someone is looking, now and on each heartbeat", async () => {
  await render();
  expect(state.mutate).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTime(COMPUTER_LOAD_HEARTBEAT_MS));
  expect(state.mutate).toHaveBeenCalledTimes(2);
});

it("stays hidden when the preference is off", async () => {
  computerLoadPreference.set(false);
  state.data = { cpuPercent: 23, memUsedBytes: 3.1 * GIB, memTotalBytes: 8 * GIB };
  await render();
  expect(container.querySelector('[data-testid="computer-load"]')).toBeNull();
  expect(state.mutate).not.toHaveBeenCalled();
});
