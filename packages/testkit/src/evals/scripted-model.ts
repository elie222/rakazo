/** One model reply in a scripted turn. A tool runs through use_tool, as a deferred one does. */
export type ScriptedReply = string | { tool: string; args: Record<string, unknown> };
/** Reads the request it answers, for an id only the running case knows. */
export type ScriptedStep = ScriptedReply | ((request: string) => ScriptedReply);

/**
 * Answers model calls from `replies` while it holds any, and from the real endpoint after that,
 * so the turns a case only needs as history run through the product without paying a model.
 */
export function scriptedModelFetch(
  replies: ScriptedStep[],
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return async (input, init) => {
    const next = replies.shift();
    if (next === undefined) return fetch(input, init);
    const reply = typeof next === "function" ? next(await new Request(input, init).text()) : next;
    const delta =
      typeof reply === "string"
        ? { content: reply }
        : {
            tool_calls: [
              {
                index: 0,
                id: `scripted_${replies.length}`,
                type: "function",
                function: {
                  name: "use_tool",
                  arguments: JSON.stringify({ name: reply.tool, arguments: reply.args }),
                },
              },
            ],
          };
    const chunk = (body: Record<string, unknown>) =>
      `data: ${JSON.stringify({ id: "scripted", object: "chat.completion.chunk", created: 0, model: "scripted", ...body })}\n\n`;
    return new Response(
      [
        chunk({
          choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }],
        }),
        chunk({
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: typeof reply === "string" ? "stop" : "tool_calls",
            },
          ],
        }),
        chunk({
          choices: [],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0 },
        }),
        "data: [DONE]\n\n",
      ].join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  };
}
