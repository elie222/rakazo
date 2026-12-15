import { projectMessages } from "@rakazo/core";

const tool = (name: string) => ({ type: "agent.tool.called", payload: { name } });
const progress = (payload: Record<string, unknown>) => ({ type: "thread.progress", payload });
const scenarios = {
  streaming: [progress({ delta: "another chunk ", streaming: true })],
  tools: [tool("shell"), tool("web_fetch")],
  mixed: [
    progress({ thinkingDelta: "Checking the result." }),
    progress({ delta: "I found " }),
    tool("shell"),
    progress({ delta: "a match." }),
    tool("web_fetch"),
  ],
};

for (const [scenario, cycle] of Object.entries(scenarios)) {
  for (const size of [100, 1_000, 10_000]) {
    const events = Array.from({ length: size }, (_, seq) => ({
      ...cycle[seq % cycle.length]!,
      id: String(seq),
      seq,
      threadId: "thread",
      runId: "run",
      createdAt: new Date(seq),
    }));
    const runs = [{ id: "run", status: "running" }];
    const replay = () => projectMessages(events, runs);
    for (let i = 0; i < 3; i++) replay();
    const samples = Array.from({ length: 9 }, () => {
      const start = performance.now();
      replay();
      return performance.now() - start;
    });
    console.log(scenario, size, "median ms", samples.sort((a, b) => a - b)[4]?.toFixed(3));
  }
}
