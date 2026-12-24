// @vitest-environment jsdom
import type { SearchHit } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rpc } from "../api/api";
import { useThreadFind } from "./thread-find";

vi.mock("../api/api", () => ({ rpc: vi.fn() }));

const hits = (count: number): SearchHit[] =>
  Array.from({ length: count }, (_, index) => ({
    kind: "message",
    botId: "bot-1",
    title: "",
    snippet: "",
    messageId: `message-${index}`,
  }));
const jump = vi.fn();
let latest: ReturnType<typeof useThreadFind>;
let root: Root;

function Probe() {
  latest = useThreadFind({ botId: "bot-1" }, jump);
  return null;
}
async function find(text: string) {
  await act(async () => latest.setQuery(text));
  await act(async () => vi.advanceTimersByTime(200));
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("opens the newest match, steps to older and newer ones and wraps around", async () => {
  vi.mocked(rpc).mockResolvedValue({ hits: hits(3) });
  await find("plan");
  expect(latest.position).toBe("1/3");
  await act(async () => latest.step(1));
  expect(latest.position).toBe("2/3");
  await act(async () => latest.step(-1));
  await act(async () => latest.step(-1));
  expect(latest.position).toBe("3/3");
  expect(jump.mock.calls.flat()).toEqual(["message-0", "message-1", "message-0", "message-2"]);
});

it("marks a full list as possibly longer and tells no matches from an unfinished search", async () => {
  expect(latest.position).toBeNull();
  vi.mocked(rpc).mockResolvedValue({ hits: hits(100) });
  await find("plan");
  expect(latest.position).toBe("1/100+");
  vi.mocked(rpc).mockResolvedValue({ hits: [] });
  await act(async () => latest.setQuery("nowhere"));
  expect(latest.position).toBeNull();
  await act(async () => vi.advanceTimersByTime(200));
  expect(latest.position).toBe("");
});

it("reports a failed search and finds the match on another try", async () => {
  vi.mocked(rpc).mockRejectedValueOnce(new Error("Search is unavailable right now"));
  await find("plan");
  expect(latest.error).toBe("Search is unavailable right now");
  expect(latest.position).toBeNull();
  vi.mocked(rpc).mockResolvedValue({ hits: hits(1) });
  await act(async () => latest.retry.onPress());
  await act(async () => vi.advanceTimersByTime(200));
  expect(latest.position).toBe("1/1");
});
