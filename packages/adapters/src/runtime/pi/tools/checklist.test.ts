import { expect, it } from "vitest";
import { PiAgentRuntime } from "../pi-runtime.js";
import { RunChecklist } from "./checklist.js";

const pending = (text: string) => ({ text, status: "pending" });

it("requires fewer pending items on the second pass and keeps the cap across handbacks", () => {
  const list = new RunChecklist();
  list.update({ items: ["a", "b", "c"].map(pending) }, []);
  expect(list.continue()).toBeDefined();
  const snapshot = list.state;
  list.update({ items: ["a", "b", "d"].map(pending) }, []);
  expect(list.continue()).toBeUndefined();
  const resumed = new RunChecklist(snapshot);
  resumed.update({ items: [pending("a"), pending("b"), { text: "c", status: "blocked" }] }, []);
  expect(resumed.continue()).toBeDefined();
  resumed.update({ items: [pending("b")] }, []);
  expect(new RunChecklist(resumed.state).continue()).toBeUndefined();
});

it("does not let secret notes replace a checklist or revive blocked work", () => {
  const list = new RunChecklist();
  list.update(
    {
      items: [
        { text: "access", status: "blocked" },
        { text: "lookup", status: "done" },
      ],
    },
    [],
  );
  expect(list.update({ items: [pending("fixture-secret")] }, ["fixture-secret"])).toHaveProperty(
    "error",
  );
  expect(list.continue()).toBeUndefined();
});

it("refreshes stale notes across a handback and drops them when the user redirects work", () => {
  const list = new RunChecklist();
  list.recordAction("send_receipt");
  list.update({ items: [pending("Archive")] }, [], 5);
  expect(list.reminder(24)).toBeUndefined();
  expect(list.reminder(25)).toContain("Archive");
  const resumed = new RunChecklist(list.state);
  expect(resumed.reminder(26)).toBeUndefined();
  expect(resumed.continue()).toContain("send_receipt");
  resumed.clear();
  expect(resumed.reminder(50)).toBeUndefined();
  expect(resumed.continue()).toBeUndefined();
});

it("withholds the early answer and stops after one follow-up without progress", async () => {
  let calls = 0;
  const runtime = new PiAgentRuntime({
    modelFetch: async () => {
      const first = ++calls === 1;
      if (calls > 3) throw new Error("Unexpected extra pass");
      const delta = first
        ? {
            tool_calls: [
              {
                index: 0,
                id: "plan",
                type: "function",
                function: {
                  name: "update_checklist",
                  arguments: JSON.stringify({ items: [pending("Read the archive")] }),
                },
              },
            ],
          }
        : { content: calls === 2 ? "All done" : "Archive inaccessible" };
      const chunk = {
        id: "fixture",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", ...delta },
            finish_reason: first ? "tool_calls" : "stop",
          },
        ],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  const events = [];
  for await (const event of runtime.run(
    {
      botId: "bot",
      threadId: "thread",
      runId: "checklist",
      prompt: "Review archive",
      instructions: "Review all files.",
      history: [],
      tools: [],
      checklist: true,
      model: {
        provider: "openai-compatible",
        id: "fixture",
        baseUrl: "http://127.0.0.1:9/v1",
        allowPrivateEndpoint: true,
        contextWindow: 128000,
      },
    },
    { signal: AbortSignal.timeout(10000) },
  ))
    events.push(event);
  expect(calls).toBe(3);
  expect(
    events
      .filter((event) => event.type === "text")
      .map((event) => event.text)
      .join(""),
  ).toBe("Archive inaccessible");
  expect(events.at(-1)).toEqual({ type: "done", text: "Archive inaccessible" });
});
