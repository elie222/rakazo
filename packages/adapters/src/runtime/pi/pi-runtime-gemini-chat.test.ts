import type { AgentRunRequest } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import { PiAgentRuntime } from "./pi-runtime.js";

it.each([
  [undefined, "MEDIUM"],
  ["low", "LOW"],
  ["xhigh", "HIGH"],
] as const)(
  "keeps a direct Hydrogen conversation on Gemini with %s reasoning",
  async (thinkingLevel, expected) => {
    const firstPrompt = "我们下周发布。先帮我写对外公告。";
    const clarification = "是公开发布还是仅给内测用户？";
    const secondPrompt = "更正一下，改到周五，只给内测用户。";
    const correction = "明白，周五向内测用户发公告。";
    const fixtureKey = "fixture-gemini-key";
    function response(text: string) {
      const body = {
        candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      };
      return new Response(`data: ${JSON.stringify(body)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    }
    const recording = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => response(clarification))
      .mockImplementationOnce(async () => response(correction));
    const runtime = new PiAgentRuntime({ modelFetch: recording });
    const model = {
      provider: "google",
      id: "gemini-4-hydrogen",
      apiKey: fixtureKey,
      thinkingLevel,
    };
    async function chat(runId: string, prompt: string, history: AgentRunRequest["history"] = []) {
      let reply = "";
      for await (const event of runtime.run(
        {
          runId,
          botId: "fixture-pm",
          threadId: "fixture-chat",
          prompt,
          instructions: "用中文简短回答。",
          model,
          history,
          tools: [],
        },
        {
          operationId: runId,
          traceId: runId,
          spaceId: "space",
          userId: "user",
          signal: new AbortController().signal,
        },
      )) {
        if (event.type === "text") reply += event.text;
      }
      return reply;
    }
    const firstReply = await chat("first", firstPrompt);
    expect(firstReply).toBe(clarification);
    await expect(
      chat("second", secondPrompt, [
        { id: "user-first", role: "user", content: firstPrompt },
        { id: "model-first", role: "assistant", content: firstReply },
      ]),
    ).resolves.toBe(correction);

    expect(recording).toHaveBeenCalledTimes(2);
    const bodies = recording.mock.calls.map(([url, options]) => {
      const endpoint = new URL(String(url));
      expect(endpoint.host).toBe("generativelanguage.googleapis.com");
      expect(endpoint.pathname).toBe("/v1beta/models/gemini-4-hydrogen:streamGenerateContent");
      expect(endpoint.searchParams.get("alt")).toBe("sse");
      expect(endpoint.searchParams.has("key")).toBe(false);
      expect(new Headers(options?.headers).get("x-goog-api-key")).toBe(fixtureKey);
      const body: unknown = JSON.parse(String(options?.body));
      expect(body).toMatchObject({
        generationConfig: { thinkingConfig: { thinkingLevel: expected } },
      });
      return body;
    });
    expect(bodies[0]).toMatchObject({
      contents: [{ role: "user", parts: [{ text: firstPrompt }] }],
    });
    expect(bodies[1]).toMatchObject({
      contents: [
        { role: "user", parts: [{ text: firstPrompt }] },
        { role: "model", parts: [{ text: clarification }] },
        { role: "user", parts: [{ text: secondPrompt }] },
      ],
    });
  },
);
