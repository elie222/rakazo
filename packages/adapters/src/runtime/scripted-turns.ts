import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";

export function* scriptedTurns(
  runId: string,
  script: NonNullable<AgentRunRequest["script"]>,
): Generator<AgentRuntimeEvent> {
  // Per-run call index so repeated tools (e.g. message_agent) get distinct
  // executionIds — delivery keys and effect replays key off this value.
  let toolCallSeq = 0;
  for (const turn of script) {
    if (turn.assistant) {
      yield { type: "progress", text: "working…", activity: true };
      yield { type: "text", text: turn.assistant };
    }
    for (const call of turn.toolCalls ?? []) {
      const executionId = `${runId}:${call.name}:${toolCallSeq++}`;
      yield {
        type: "tool",
        name: call.name,
        args: call.args,
        executionId,
      };
    }
    if (turn.ask) {
      yield {
        type: "ask",
        text: turn.ask.text,
        detail: turn.ask.detail,
        actions: turn.ask.actions,
      };
      return;
    }
    if (turn.takeover) {
      yield { type: "takeover", reason: turn.takeover.reason };
      return;
    }
    if (turn.complete) {
      yield {
        type: "usage",
        inputTokens: 12,
        outputTokens: 40,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        provider: "scripted",
        model: "scripted",
      };
      yield { type: "done", text: turn.assistant };
      return;
    }
  }
  yield { type: "text", text: "done." };
  yield { type: "done", text: "done." };
}
