// @vitest-environment ctrl-dom
import { afterEach, expect, it, vi } from "vitest";
import { reportReplyTime } from "./monitoring";
import { endReply, replyRendered, trackSend } from "./reply-timing";

vi.mock("./monitoring", () => ({ reportReplyTime: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
it("ignores activity and waits for the committed reply even if completion arrives first", () => {
  let now = 105;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => cb());
  trackSend("r", 100);
  const msg = { id: "progress:r", runId: "r", role: "bot" as const };
  replyRendered({ ...msg, blocks: [{ kind: "progress", text: "reading", activity: true }] });
  now = 150;
  replyRendered({ ...msg, blocks: [{ kind: "progress", text: "Hello" }] });
  now = 200;
  endReply("r", true);
  now = 215;
  replyRendered({ ...msg, id: "final", blocks: [{ kind: "text", text: "Hello!" }] });
  expect(vi.mocked(reportReplyTime).mock.calls).toEqual([
    ["chat.send_ack", 5],
    ["chat.first_reply_paint", 50],
    ["chat.completion_received", 100],
    ["chat.last_reply_paint", 115],
  ]);
});

it("does not charge completion delays or repeat renders to an already painted answer", () => {
  let now = 100;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => cb());
  trackSend("slow", 100);
  const msg = {
    id: "answer",
    runId: "slow",
    role: "bot" as const,
    blocks: [{ kind: "text" as const, text: "Hello" }],
  };
  now = 300;
  replyRendered(msg);
  now = 30000;
  replyRendered(msg);
  endReply("slow", true);
  expect(reportReplyTime).toHaveBeenCalledWith("chat.last_reply_paint", 200);
  expect(reportReplyTime).toHaveBeenCalledWith("chat.completion_received", 29900);
});
