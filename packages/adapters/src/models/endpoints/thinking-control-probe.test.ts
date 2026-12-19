import { describe, expect, it, vi } from "vitest";
import { detectThinkingControl, withCheckedThinking } from "./thinking-control-probe.js";

const baseUrl = "http://127.0.0.1:8090/v1";
const model = { id: "served-model", baseUrl, allowPrivateEndpoint: true };

type Body = {
  reasoning_effort?: string;
  enable_thinking?: boolean;
  chat_template_kwargs?: { enable_thinking?: boolean };
};

function stream(delta: Record<string, unknown>, finish = "stop"): Response {
  const chunk = (d: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: model.id, choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`;
  return new Response(`${chunk(delta, null)}${chunk({}, finish)}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

/** A server that thinks unless `stops` says this request turned it off. */
function server(stops: (body: Body) => boolean, refuses?: (body: Body) => boolean) {
  return vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Body;
    if (refuses?.(body)) return new Response('{"error":"bad request"}', { status: 400 });
    return stream(stops(body) ? { content: "OK" } : { reasoning_content: "Hmm." });
  });
}

describe("detectThinkingControl", () => {
  it.each([
    ["reasoning-effort", (body: Body) => body.reasoning_effort === "none"],
    ["enable-thinking", (body: Body) => body.enable_thinking === false],
    ["chat-template", (body: Body) => body.chat_template_kwargs?.enable_thinking === false],
  ] as const)("finds a server that obeys %s", async (control, stops) => {
    await expect(detectThinkingControl(model, { fetch: server(stops) })).resolves.toEqual({
      reasoning: true,
      thinkingControl: control,
    });
  });

  it("reads an empty thought around the answer as no thinking", async () => {
    const emptyThought = vi.fn<typeof fetch>(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Body;
      return stream(
        body.enable_thinking === false
          ? { content: "<think>\n\n</think>OK" }
          : { reasoning_content: "Hmm." },
      );
    });
    await expect(detectThinkingControl(model, { fetch: emptyThought })).resolves.toEqual({
      reasoning: true,
      thinkingControl: "enable-thinking",
    });
  });

  it("moves past a server that refuses the effort none", async () => {
    const fetch = server(
      (body) => body.enable_thinking === false,
      (body) => body.reasoning_effort === "none",
    );
    await expect(detectThinkingControl(model, { fetch })).resolves.toEqual({
      reasoning: true,
      thinkingControl: "enable-thinking",
    });
  });

  it("leaves unchecked a model that used up its tokens without showing anything", async () => {
    const hidden = vi.fn<typeof fetch>(async () => stream({ content: "" }, "length"));
    await expect(detectThinkingControl(model, { fetch: hidden })).resolves.toBeUndefined();
  });

  it("marks a model that never thinks, in one request", async () => {
    const fetch = server(() => true);
    await expect(detectThinkingControl(model, { fetch })).resolves.toEqual({
      reasoning: false,
      thinkingControl: "reasoning-effort",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps the standard field for a model nothing stops", async () => {
    await expect(detectThinkingControl(model, { fetch: server(() => false) })).resolves.toEqual({
      reasoning: true,
      thinkingControl: "reasoning-effort",
    });
  });

  it("decides nothing when the server cannot be asked", async () => {
    const down = vi.fn<typeof fetch>(async () => new Response("down", { status: 503 }));
    await expect(detectThinkingControl(model, { fetch: down })).resolves.toBeUndefined();
  });
});

describe("withCheckedThinking", () => {
  const secret = {
    kind: "openai_compatible" as const,
    baseUrl,
    enabledModelIds: ["checked", "new"],
  };

  it("keeps answers from the same endpoint and checks only new models", async () => {
    const fetch = server((body) => body.enable_thinking === false);
    const previous = {
      ...secret,
      listedModels: { checked: { reasoning: true, thinkingControl: "chat-template" as const } },
    };
    const listed = await withCheckedThinking(secret, previous, undefined, {
      fetch,
      allowPrivateEndpoint: true,
    });
    expect(listed).toEqual({
      checked: { reasoning: true, thinkingControl: "chat-template" },
      new: { reasoning: true, thinkingControl: "enable-thinking" },
    });
  });

  it("checks again after the endpoint changes", async () => {
    const previous = {
      ...secret,
      baseUrl: "http://127.0.0.1:9999/v1",
      listedModels: { checked: { reasoning: true, thinkingControl: "chat-template" as const } },
    };
    const listed = await withCheckedThinking(secret, previous, undefined, {
      fetch: server(() => true),
      allowPrivateEndpoint: true,
    });
    expect(listed?.checked).toEqual({ reasoning: false, thinkingControl: "reasoning-effort" });
  });
});
