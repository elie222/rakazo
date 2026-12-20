import type { NativeCalendarRequest } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { serveNativeRequests } from "./serve-native-requests.js";

const note: NativeCalendarRequest = {
  id: "request",
  runId: "run",
  threadId: "thread",
  remainingMs: 5000,
  operation: { action: "create_note", input: { title: "Test", text: "Hello" } },
};

it("retries a lost claim with the same attempt and never retries the native write", async () => {
  const attempts: string[] = [];
  const perform = vi.fn(async () => {
    throw new Error("lost after save");
  });
  const report = vi.fn(async () => true);
  await serveNativeRequests({
    deviceKey: "device",
    current: () => true,
    pending: async () => [note],
    prepare: async () => ({ perform }),
    claim: async ({ attemptId }) => {
      attempts.push(attemptId);
      if (attempts.length === 1) throw new Error("lost after claim");
      return note;
    },
    report,
    failed: () => {},
  });
  expect(attempts).toEqual([expect.any(String), attempts[0]]);
  expect(perform).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ attemptId: attempts[0], response: { status: "uncertain" } }),
  );
});
