import { expect, it, vi } from "vitest";
import { parseNotchState } from "./notch.js";

vi.mock("electron", () => ({}));
vi.mock("../ipc/ipc.js", () => ({ handleIpc: vi.fn() }));

const row = { chatKey: "bot:a", title: "Maya", line: "Needs you", status: "waiting" };

it("keeps a well-formed state and caps its rows", () => {
  const rows = Array.from({ length: 9 }, () => row);
  expect(parseNotchState({ count: 9, waiting: 9, rows })?.rows).toHaveLength(6);
});

it.each([
  null,
  "state",
  { count: -1, waiting: 0, rows: [] },
  { count: 1, waiting: 0, rows: [{ ...row, status: "done" }] },
  { count: 1, waiting: 0, rows: [{ ...row, line: "x".repeat(201) }] },
])("rejects a malformed state (%j)", (state) => {
  expect(parseNotchState(state)).toBeNull();
});
