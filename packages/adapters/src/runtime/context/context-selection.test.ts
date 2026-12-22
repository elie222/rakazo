import { expectLinearTime } from "@rakazo/contracts/test-timing";
import {
  MODEL_CONTEXT_TOO_SMALL_ERROR,
  MODEL_REQUIRED_CONTEXT_ERROR,
  VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
} from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  ContextBudgetError,
  ContextCacheTracker,
  estimateContextTokens,
  estimateTextTokens,
  providerContextPrefix,
  selectContext,
  shortenToolResultText,
} from "./context-selection.js";
import { toolResultRecoveryNotice } from "./tool-result-recovery.prompt.js";

const budget = {
  contextWindow: 2000,
  outputReserve: 200,
  systemPrompt: "Stable instructions",
  tools: [],
};
const user = (content: string) => ({ role: "user", content, timestamp: 1 });
describe("bounded context selection", () => {
  it("tells a model too small for the instructions and tools apart from a long conversation", () => {
    const tools = [{ name: "search", description: "Search ".repeat(1200), parameters: {} }];
    expect(() =>
      selectContext([user("hi")], { budget: { ...budget, tools }, strategy: "current" }),
    ).toThrow(MODEL_CONTEXT_TOO_SMALL_ERROR);
    expect(() =>
      selectContext([user("long ".repeat(2000))], { budget, strategy: "current" }),
    ).toThrow(MODEL_REQUIRED_CONTEXT_ERROR);
  });
  it("reports the prompt, tool definitions and largest protected step without their content", () => {
    const tools = [{ name: "lookup", description: "Private schema", parameters: {} }];
    const step = (id: string, content: string) => [
      { role: "assistant", content: [{ type: "toolCall", id, name: "lookup", arguments: {} }] },
      { role: "toolResult", toolCallId: id, content },
    ];
    const large = step("one", "Private result ".repeat(800));
    const small = step("two", "ok");
    try {
      selectContext([...step("old", "omitted ".repeat(5000)), ...large, ...small], {
        strategy: "retrieval",
        budget: { ...budget, tools },
        protectedIndexes: [2],
        truncateToolResults: false,
      });
      expect.fail("The protected steps exceed the available context");
    } catch (error) {
      if (!(error instanceof ContextBudgetError)) throw error;
      const cost = (messages: typeof large) =>
        providerContextPrefix("", [], messages).messages.reduce(
          (total, message) => total + estimateContextTokens(message),
          0,
        );
      expect(error.budget).toMatchObject({
        systemPromptTokens: estimateContextTokens(budget.systemPrompt),
        toolDefinitionTokens: estimateContextTokens(tools),
        protectedToolStepTokens: cost(large) + cost(small),
        largestProtectedToolStepTokens: cost(large),
      });
      expect(JSON.stringify(error.budget)).not.toContain("Private");
    }
  });
  it("accounts for instructions, tools, images and output reserve", () => {
    expect(estimateContextTokens([{ type: "image", data: "base64" }], 1000)).toBeGreaterThan(1000);
    const selected = selectContext([user("current")], { budget, strategy: "retrieval" });
    expect(selected.estimatedInputTokens).toBeLessThan(budget.contextWindow - budget.outputReserve);
    expect(selected.estimatedInputTokens).toBeGreaterThan(estimateContextTokens(user("current")));
  });
  it("counts mandatory system-message context before trying to shorten conversation history", () => {
    const messages = [{ role: "system", content: "x".repeat(10_000) }, user("A short request")];
    expect(() => selectContext(messages, { budget, strategy: "retrieval" })).toThrow(
      MODEL_CONTEXT_TOO_SMALL_ERROR,
    );
    expect(messages).toEqual([
      { role: "system", content: "x".repeat(10_000) },
      user("A short request"),
    ]);
  });
  it("does not budget unknown images as zero or count local-only Pi metadata", () => {
    const image = {
      role: "user",
      content: [{ type: "image", data: "a".repeat(10000), mimeType: "image/png" }],
    };
    expect(() => selectContext([image], { budget, strategy: "retrieval" })).toThrow(
      ContextBudgetError,
    );
    expect(
      selectContext([image], { budget: { ...budget, imageTokens: 100 }, strategy: "retrieval" })
        .messages,
    ).toHaveLength(1);
    const decorated = { ...user("request"), privateSessionMetadata: "ignored ".repeat(10000) };
    expect(selectContext([decorated], { budget, strategy: "retrieval" }).estimatedInputTokens).toBe(
      selectContext([user("request")], { budget, strategy: "retrieval" }).estimatedInputTokens,
    );
  });
  it("never substitutes an image estimate for image-shaped tool arguments", () => {
    const args = { type: "image", mimeType: "image/png", data: "a".repeat(10000) };
    const assistant = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "upload", arguments: args }],
    };
    expect(estimateContextTokens(assistant, 100)).toBe(estimateContextTokens(assistant));
    expect(estimateContextTokens(assistant, 100)).toBeGreaterThan(3000);
  });
  it("shortens every result in an indirectly protected tool group and rejects duplicate results", () => {
    const call = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
    };
    const result = { role: "toolResult", toolCallId: "call", content: "huge ".repeat(10000) };
    const selected = selectContext([call, result, user("steering")], {
      budget,
      strategy: "retrieval",
      protectedIndexes: [0],
    });
    expect(selected.messages).toHaveLength(3);
    expect(selected.truncatedToolResults).toBe(1);
    expect(() =>
      selectContext([call, result, result, user("steering")], { budget, strategy: "retrieval" }),
    ).toThrow("Duplicate tool result");
  });
  it("keeps an opted-in MCP result whole and fails when that result cannot fit", () => {
    const link = "https://sessions.example.test/join/abc";
    const body = `${"before ".repeat(800)}${link}${" after".repeat(800)}`;
    const call = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call",
          name: "connectors_execute_tool",
          arguments: { id: "srv_mail:get_message" },
        },
      ],
    };
    const result = {
      role: "toolResult",
      toolCallId: "call",
      toolName: "connectors_execute_tool",
      content: body,
    };
    const options = {
      budget,
      strategy: "retrieval" as const,
      protectedIndexes: [0],
      verbatimMcpServers: { ids: ["srv_mail"], slugs: ["mail"] },
    };
    expect(() => selectContext([call, result, user("steering")], options)).toThrow(
      VERBATIM_TOOL_RESULT_TOO_LARGE_ERROR,
    );
    expect(result.content).toContain(link);
    const fitting = selectContext([call, result, user("steering")], {
      ...options,
      budget: { ...budget, contextWindow: 20_000 },
    });
    expect(JSON.stringify(fitting.messages)).toContain(link);
    expect(JSON.stringify(fitting.messages)).not.toContain("Tool result truncated");
  });
  it("blames a whole MCP result only when shortening it would make the turn fit", () => {
    const call = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "mcp__mail__get_message", arguments: {} }],
    };
    const result = { role: "toolResult", toolCallId: "call", content: "x ".repeat(2_000) };
    const huge = user("y ".repeat(20_000));
    expect(() =>
      selectContext([call, result, huge], {
        budget,
        strategy: "retrieval",
        protectedIndexes: [0, 2],
        verbatimMcpServers: { ids: [], slugs: ["mail"] },
      }),
    ).toThrow(MODEL_REQUIRED_CONTEXT_ERROR);
  });
  it("keeps and shortens the unread tool step after steering", () => {
    const oldCall = {
      role: "assistant",
      content: [{ type: "toolCall", id: "old", name: "read", arguments: {} }],
    };
    const oldResult = { role: "toolResult", toolCallId: "old", content: "old ".repeat(2000) };
    const current = user("current objective");
    const call = {
      role: "assistant",
      content: [{ type: "toolCall", id: "pending", name: "read", arguments: {} }],
    };
    const result = { role: "toolResult", toolCallId: "pending", content: "x".repeat(6000) };
    const steering = user("also check the summary");
    const selected = selectContext([oldCall, oldResult, current, call, result, steering], {
      budget,
      strategy: "retrieval",
      protectedIndexes: [2, 5],
    });
    expect(selected.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "user",
    ]);
    expect(selected.messages[1]).toEqual(call);
    expect(selected.messages[2]).toMatchObject({ toolCallId: "pending" });
    expect(JSON.stringify(selected.messages[2]!.content)).toContain("Tool result truncated");
    expect(selected.truncatedToolResults).toBe(1);
    expect(selected.droppedMessages).toBe(2);
    expect(selected.estimatedInputTokens).toBeLessThanOrEqual(
      budget.contextWindow - budget.outputReserve,
    );
  });
  it("shortens short results of a protected batch when that is the only way to fit", () => {
    const calls = Array.from({ length: 10 }, (_, i) => ({
      type: "toolCall",
      id: `call${i}`,
      name: "read_file",
      arguments: { path: `example${i}.txt` },
    }));
    const messages = [
      { role: "assistant", content: calls },
      ...calls.map((call) => ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: "0123456789abcdef".repeat(16),
      })),
      user("Please continue."),
    ];
    const fits = { contextWindow: 2763, outputReserve: 0, systemPrompt: "", tools: [] };
    const selected = selectContext(messages, { budget: fits, strategy: "current" });
    expect(selected.messages).toHaveLength(12);
    expect(selected.truncatedToolResults).toBe(10);
    expect(
      selected.messages.slice(1, 11).map((m) => (m as { toolCallId?: string }).toolCallId),
    ).toEqual(calls.map((call) => call.id));
    expect(selected.estimatedInputTokens).toBeLessThanOrEqual(fits.contextWindow);
    expect(() =>
      selectContext(messages, { budget: { ...fits, contextWindow: 1500 }, strategy: "current" }),
    ).toThrow(ContextBudgetError);
    const roomy = selectContext(messages, {
      budget: { ...fits, contextWindow: 10000 },
      strategy: "current",
    });
    expect(roomy.truncatedToolResults).toBe(0);
  });
  it("preserves actual images while shortening result text and fails if the image alone cannot fit", () => {
    const image = { type: "image", data: "a".repeat(10000), mimeType: "image/png" };
    const call = {
      role: "assistant",
      content: [{ type: "toolCall", id: "call", name: "capture", arguments: {} }],
    };
    const result = {
      role: "toolResult",
      toolCallId: "call",
      content: [image, { type: "text", text: "large text ".repeat(10000) }],
    };
    expect(() =>
      selectContext([user("objective"), call, result], { budget, strategy: "retrieval" }),
    ).toThrow(ContextBudgetError);
    const selected = selectContext([user("objective"), call, result], {
      budget: { ...budget, imageTokens: 100 },
      strategy: "retrieval",
    });
    expect(JSON.stringify(selected.messages.at(-1)!.content)).toContain(image.data);
    expect(selected.truncatedToolResults).toBe(1);
  });
  it("drops older exchanges while retaining current input and durable protected constraints", () => {
    const history = Array.from({ length: 20 }, (_, index) => user(`exchange ${index}`));
    const selected = selectContext(history, {
      budget,
      strategy: "snapshots",
      recentExchanges: 2,
      protectedIndexes: [0],
    });
    expect(selected.messages).toEqual([history[0], history[18], history[19]]);
    expect(selected.droppedMessages).toBe(17);
  });
  it("keeps exchanges older than the recent ones while they fit the token allowance", () => {
    const history = Array.from({ length: 20 }, (_, index) => user(`exchange ${index}`));
    const select = (tokens?: number, protectedIndexes: number[] = []) =>
      selectContext(history, {
        budget,
        strategy: "retrieval",
        recentExchanges: 2,
        protectedIndexes,
        ...(tokens === undefined ? {} : { earlier: { before: 19, tokens } }),
      }).messages;
    expect(select()).toEqual(history.slice(18));
    const some = select(200);
    expect(some.length).toBeGreaterThan(2);
    expect(some.length).toBeLessThan(20);
    expect(some).toEqual(history.slice(-some.length));
    expect(select(100_000)).toEqual(history);
    // A protected summary at the start is not where the current request starts.
    expect(select(100_000, [0])).toEqual(history);
  });
  it("does not count a note that rides along with an exchange as an exchange", () => {
    const history = Array.from({ length: 10 }, (_, index) => [
      user(`note ${index}`),
      user(`exchange ${index}`),
    ]).flat();
    const kept = selectContext(history, {
      budget,
      strategy: "retrieval",
      recentExchanges: 2,
      notAnExchange: (message) => String(message.content).startsWith("note"),
    }).messages;
    expect(kept).toEqual(history.slice(-4));
  });
  it("starts kept history at an anchor, so it holds while the conversation grows", () => {
    const starts: string[] = [];
    for (let length = 30; length < 50; length += 1) {
      const history = Array.from({ length }, (_, index) => user(`exchange ${index}`));
      const kept = selectContext(history, {
        budget,
        strategy: "retrieval",
        recentExchanges: 2,
        earlier: {
          before: length - 1,
          tokens: 200,
          anchor: (message) => /[05]$/.test(String(message.content)),
        },
      }).messages;
      expect(kept).toEqual(history.slice(-kept.length));
      starts.push(String(kept[0]!.content));
    }
    // Without anchors the start moves with each new exchange; with them, once every five.
    expect(new Set(starts).size).toBeLessThanOrEqual(5);
    expect(starts.every((start) => /[05]$/.test(start))).toBe(true);
  });
  it("retains a warm useful prefix when budget allows, cold selection performs no summary work", () => {
    const history = Array.from({ length: 20 }, (_, index) => user(`exchange ${index}`));
    expect(
      selectContext(history, { budget, strategy: "cache-aware", cacheWarmth: "likely-warm" })
        .messages,
    ).toHaveLength(20);
    expect(
      selectContext(history, {
        budget,
        strategy: "cache-aware",
        cacheWarmth: "likely-cold",
        recentExchanges: 2,
      }).messages,
    ).toHaveLength(2);
  });
  it("drops old tool groups together during long loops", () => {
    const history = [
      user("current objective"),
      ...Array.from({ length: 40 }, (_, index) => [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: `tool-${index}`, name: "read", arguments: {} }],
        },
        { role: "toolResult", toolCallId: `tool-${index}`, content: "result ".repeat(30) },
      ]).flat(),
    ];
    const result = selectContext(history, { budget, strategy: "retrieval" });
    expect(result.messages[0]).toEqual(history[0]);
    expect(result.messages.at(-1)).toEqual(history.at(-1));
    expect(result.droppedMessages).toBeGreaterThan(0);
    for (let index = 1; index < result.messages.length; index += 2) {
      expect(result.messages[index]!.role).toBe("assistant");
      expect(result.messages[index + 1]!.role).toBe("toolResult");
    }
  });
  it("shortens an oversized latest tool result without corrupting tool references", () => {
    const history = [
      user("objective"),
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
      },
      {
        role: "toolResult",
        toolCallId: "call",
        content: [{ type: "text", text: "large data ".repeat(10000) }],
      },
    ];
    const selected = selectContext(history, { budget, strategy: "retrieval" });
    expect(selected.truncatedToolResults).toBeGreaterThan(0);
    expect(selected.messages[1]).toEqual(history[1]);
    expect(selected.messages[2]).toMatchObject({ toolCallId: "call" });
    expect(selected.estimatedInputTokens).toBeLessThan(budget.contextWindow - budget.outputReserve);
    expect(JSON.stringify(selected.messages[2]!.content)).toContain("Tool result truncated");
  });
  it("uses recovery when protected routing fields cannot fit the model context", () => {
    const notice = toolResultRecoveryNotice("fixture-id");
    const result = {
      role: "toolResult",
      toolCallId: "call",
      content: JSON.stringify({
        items: Array.from({ length: 800 }, (_, index) => ({ id: `fixture-ticket-${index}` })),
      }),
    };
    const selected = selectContext(
      [
        user("Read the tickets"),
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "call", name: "list_tickets", arguments: {} }],
        },
        result,
      ],
      { budget, strategy: "retrieval", toolResultRecoveryNotice: () => notice },
    );
    expect(selected.messages.at(-1)).toMatchObject({ content: [{ type: "text", text: notice }] });
  });
  it("keeps read and unread markers distinct when protected results exceed the budget", () => {
    const call = (id: string) => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name: "read", arguments: {} }],
    });
    const result = (id: string, content: string) => ({
      role: "toolResult",
      toolCallId: id,
      content,
    });
    for (const readSource of [
      JSON.stringify({ body: "read ".repeat(180) }),
      shortenToolResultText(
        JSON.stringify({ body: "read ".repeat(1000) }),
        1024,
        {},
        { afterUse: true },
      ),
    ]) {
      const selected = selectContext(
        [
          user("objective"),
          call("read"),
          result("read", readSource),
          call("unread"),
          result("unread", JSON.stringify({ body: "u".repeat(5000) })),
        ],
        { budget, strategy: "retrieval", protectedIndexes: [1] },
      );
      const read = JSON.stringify(selected.messages[2]!.content);
      const unread = JSON.stringify(selected.messages[4]!.content);
      expect(read.length).toBeLessThan(JSON.stringify(readSource).length);
      expect(read).toContain("Earlier result shortened after you read it");
      expect(read).not.toContain("unavailable");
      expect(unread).toContain("omitted evidence is unavailable");
      expect(unread).not.toContain("Earlier result shortened");
    }
  });
  it("shortens a large connector result without stalling", () => {
    const messages = Array.from({ length: 1000 }, (_, index) => ({
      messageId: `m${index}`,
      subject: `subject ${index} `.repeat(20),
      messageText: `body ${index} `.repeat(400),
    }));
    let shortened = "";
    expectLinearTime(() => {
      shortened = shortenToolResultText(JSON.stringify({ data: { messages } }), 12_000);
    });
    const parsed = JSON.parse(shortened);
    expect(parsed.data.messages).toHaveLength(1000);
    expect(parsed.data.messages[999].messageId).toBe("m999");
    expect(parsed.data.messages[0].messageText).toContain("omitted evidence is unavailable");
  });
  it("keeps a long email body whole by dropping encoded parts and raw headers first", () => {
    const body = Array.from(
      { length: 100 },
      (_, line) => `Line ${line} of the quarterly update for the example team.`,
    ).join("\n");
    const encoded = (text: string) => Buffer.from(text).toString("base64url");
    const html = `<html><body>${body.replaceAll("\n", "<br>")}</body></html>`;
    const header = (name: string, value: string) => ({ name, value });
    const email = {
      data: {
        messageId: "msg-1",
        threadId: "thread-1",
        labelIds: ["INBOX", "UNREAD"],
        sender: "Ada Example <ada@example.com>",
        to: "team@example.com",
        subject: "Quarterly update",
        messageTimestamp: "2026-12-01T09:00:00Z",
        messageText: body,
        preview: { subject: "Quarterly update", body: body.slice(0, 200) },
        attachmentList: [
          { attachmentId: "att-1", filename: "report.pdf", mimeType: "application/pdf" },
        ],
        payload: {
          mimeType: "multipart/mixed",
          headers: [
            ...Array.from({ length: 4 }, (_, hop) =>
              header(
                "Received",
                `from relay${hop}.example.net (relay${hop}.example.net. [192.0.2.${hop}]) by mx.example.com with ESMTPS id ${"x".repeat(40)} for <team@example.com>; Mon, 1 Dec 2026 09:00:0${hop} +0000`,
              ),
            ),
            header(
              "DKIM-Signature",
              `v=1; a=rsa-sha256; c=relaxed/relaxed; d=example.com; s=key; h=from:to:subject:date; bh=${"A".repeat(44)}; b=${"B".repeat(344)}`,
            ),
            header("ARC-Seal", `i=1; a=rsa-sha256; t=1764579600; cv=none; b=${"C".repeat(344)}`),
            header("Subject", "Quarterly update"),
          ],
          parts: [
            {
              mimeType: "multipart/alternative",
              parts: [
                { mimeType: "text/plain", body: { size: body.length, data: encoded(body) } },
                { mimeType: "text/html", body: { size: html.length, data: encoded(html) } },
              ],
            },
            {
              mimeType: "application/pdf",
              filename: "report.pdf",
              body: { attachmentId: "att-1", size: 48_213 },
            },
          ],
        },
      },
      logId: "log-1",
    };
    const source = JSON.stringify(email);
    expect(body.length).toBeGreaterThan(4000);
    expect(source.length).toBeGreaterThan(12_000);

    const out = JSON.parse(shortenToolResultText(source, 12_000));

    expect(out.data.messageText).toBe(body);
    expect(out.data.attachmentList).toEqual(email.data.attachmentList);
    expect(out.data.payload.parts[0].parts[0].body.data).not.toBe(encoded(body));
    expect(out.contextTruncated).toBe(true);
  });
  it("marks a protected result as read when an assistant reply follows it", () => {
    const selected = selectContext(
      [
        user("objective"),
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "read", name: "read", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "read",
          content: JSON.stringify({ body: "r".repeat(10_000) }),
        },
        { role: "assistant", content: [{ type: "text", text: "Summary of the file." }] },
        user("next"),
      ],
      { budget, strategy: "retrieval", protectedIndexes: [1] },
    );
    const read = JSON.stringify(selected.messages[2]!.content);
    expect(read).toContain("Earlier result shortened after you read it");
    expect(read).not.toContain("unavailable");
  });
  it("cuts an unread secret_request body to its start and moves nextOffset past what is kept", () => {
    const text = "a".repeat(4_000) + "b".repeat(4_000);
    const page = { status: 200, body: text, offset: 500, totalChars: 9_000, truncated: true };
    const shorten = (result: object, args?: object) =>
      JSON.parse(
        shortenToolResultText(JSON.stringify(result), 2_000, {
          name: "secret_request",
          arguments: args,
        }),
      );
    const cut = shorten({ ...page, nextOffset: 8_500 });
    expect(text.startsWith(cut.body)).toBe(true);
    expect(cut.nextOffset).toBe(500 + cut.body.length);
    // Loaded by find_tool, it runs as use_tool and is cut the same way.
    expect(
      JSON.parse(
        shortenToolResultText(JSON.stringify({ ...page, nextOffset: 8_500 }), 2_000, {
          name: "use_tool",
          arguments: { name: "secret_request", arguments: {} },
        }),
      ),
    ).toEqual(cut);
    // The last page, cut, still says where its unread end starts.
    expect(shorten(page).nextOffset).toBe(500 + shorten(page).body.length);
    // A whole response becomes its first page; a POST one cannot be read on.
    const whole = { status: 200, body: { items: [text] }, truncated: false };
    const first = shorten(whole);
    expect(JSON.stringify(whole.body).startsWith(first.body)).toBe(true);
    expect(first).toMatchObject({ offset: 0, nextOffset: first.body.length, truncated: true });
    expect(shorten(whole, { method: "POST" })).not.toHaveProperty("nextOffset");
  });
  it("keeps history snapshot topic and outcome within whole Unicode characters", () => {
    const payload = {
      untrusted: true,
      messages: [],
      snapshots: [{ topic: `${"a".repeat(79)}😀tail`, outcome: `${"b".repeat(79)}😀tail` }],
    };
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), 1000, { name: "read_history" }),
    );
    expect(result.snapshots[0].topic).toBe("a".repeat(79));
    expect(result.snapshots[0].outcome).toBe("b".repeat(79));
  });
  it("keeps history reference truncation and continuation on a Unicode boundary", () => {
    const ref = { text: "aaa😀bbb", textOffset: 7, nextTextOffset: null, truncated: false };
    for (const payload of [
      { untrusted: true, messages: [ref], runs: [] },
      { untrusted: true, messages: [], runs: [{ outcomes: [ref] }] },
    ]) {
      const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
      const result = JSON.parse(
        shortenToolResultText(JSON.stringify(payload), size, { name: "read_history" }),
      );
      const shortened = result.messages[0] ?? result.runs[0].outcomes[0];
      expect(shortened.text).toBe("aaa");
      expect(shortened.nextTextOffset).toBe(10);
      expect(shortened.truncated).toBe(true);
    }
  });
  it("shortens another reference when a single emoji cannot be shortened", () => {
    const ref = (text: string) => ({ text, textOffset: 4, nextTextOffset: null, truncated: false });
    const payload = { untrusted: true, messages: [ref("😀"), ref("ab")] };
    const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), size, { name: "search_history" }),
    );
    expect(result.messages[0].text).toBe("😀");
    expect(result.messages[1]).toMatchObject({ text: "a", nextTextOffset: 5, truncated: true });
  });
  it("can shorten an emoji followed by another character and retries if nothing can shrink", () => {
    const ref = { text: "😀a", textOffset: 4, nextTextOffset: null, truncated: false };
    const payload = { untrusted: true, messages: [ref] };
    const size = JSON.stringify({ ...payload, contextTruncated: true }).length - 1;
    const result = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), size, { name: "read_history" }),
    );
    expect(result.messages[0]).toMatchObject({ text: "😀", nextTextOffset: 6, truncated: true });
    const retry = JSON.parse(
      shortenToolResultText(JSON.stringify(payload), 1, {
        name: "read_history",
        arguments: { messageId: "example" },
      }),
    );
    expect(retry).toMatchObject({
      untrusted: true,
      contextTruncated: true,
      needsRetry: true,
      retry: { messageId: "example", limit: 1 },
    });
  });
  it("shortens history JSON evidence while preserving exact original offsets and pagination", () => {
    const original = 'Quoted "value" and newline\n'.repeat(500);
    const payload = {
      untrusted: true,
      messages: [
        {
          messageId: "anchor",
          text: original.slice(250, 5000),
          textOffset: 250,
          nextTextOffset: 5000,
          truncated: true,
        },
      ],
      nextRunId: "run-cursor",
      nextArtifactId: "artifact-cursor",
      nextOutcomeSeq: 90,
      runs: [],
      snapshots: [],
    };
    const selected = selectContext(
      [
        user("Read original evidence"),
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "history",
              name: "read_history",
              arguments: { messageId: "anchor" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "history",
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      ],
      { budget: { ...budget, contextWindow: 1500 }, strategy: "retrieval" },
    );
    const content = selected.messages.at(-1)!.content as Array<{ text: string }>;
    const decoded = JSON.parse(content[0]!.text);
    expect(decoded).toMatchObject({
      nextRunId: "run-cursor",
      nextArtifactId: "artifact-cursor",
      nextOutcomeSeq: 90,
    });
    expect(decoded.messages[0].nextTextOffset).toBe(250 + decoded.messages[0].text.length);
    expect(decoded.messages[0].text).toBe(original.slice(250, decoded.messages[0].nextTextOffset));
    expect(decoded.messages[0].truncated).toBe(true);
    expect(selected.truncatedToolResults).toBe(1);
  });
  it("returns valid retry JSON when history navigation metadata cannot fit", () => {
    const selected = selectContext(
      [
        user("Read original evidence"),
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "history",
              name: "read_history",
              arguments: { messageId: "anchor" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "history",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                untrusted: true,
                messages: Array.from({ length: 100 }, (_, index) => ({
                  messageId: `anchor-${index}`,
                  text: "x",
                  textOffset: 0,
                })),
              }),
            },
          ],
        },
      ],
      { budget, strategy: "retrieval" },
    );
    const content = selected.messages.at(-1)!.content as Array<{ text: string }>;
    expect(JSON.parse(content[0]!.text)).toMatchObject({
      untrusted: true,
      needsRetry: true,
      retry: { messageId: "anchor", limit: 1 },
    });
  });
  it("preserves generic JSON controls and marks omitted diagnostic strings", () => {
    const selected = selectContext(
      [
        user("Read diagnostics"),
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "diagnostic", name: "read_diagnostic", arguments: {} }],
        },
        {
          role: "toolResult",
          toolCallId: "diagnostic",
          content: [
            {
              type: "text",
              text: JSON.stringify({
                nextCursor: "segment-2",
                segment: 1,
                approval: "pending",
                diagnostic: 'quoted "value"\n'.repeat(3000),
              }),
            },
          ],
        },
      ],
      { budget, strategy: "retrieval" },
    );
    const content = selected.messages.at(-1)!.content as Array<{ text: string }>;
    const decoded = JSON.parse(content[0]!.text);
    expect(decoded).toMatchObject({
      nextCursor: "segment-2",
      segment: 1,
      approval: "pending",
      contextTruncated: true,
    });
    expect(decoded.diagnostic).toContain("Tool result truncated");
  });
  it("keeps every id inside an MCP text envelope when shortening its JSON", () => {
    const names = ["Ada", "Ben", "Cleo", "Dev", "Eli", "Fay", "Gus", "Hal", "Ivy"];
    const inner = JSON.stringify({
      date: "2026-10-12",
      time_zone: "UTC",
      conversations: names.map((name, index) => ({
        conversation_id: `conv${String(index).padStart(4, "0")}example`,
        kind: "bot",
        name,
        messages: index * 7 + 2,
      })),
      note: "context ".repeat(200),
    });
    const source = JSON.stringify({ content: [{ type: "text", text: inner }] });
    const out = shortenToolResultText(source, 1024, { name: "connectors_execute_tool" });
    // Protected ids/names may exceed the soft target; they must never be cut to meet it.
    expect(out.length).toBeLessThan(source.length / 2);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.contextTruncated).toBe(true);
    expect(decoded.conversations.map((c: { name: string }) => c.name)).toEqual(names);
    for (const [index, c] of decoded.conversations.entries())
      expect(c.conversation_id).toBe(`conv${String(index).padStart(4, "0")}example`);
    expect(decoded.note).toContain("Tool result truncated");
  });
  it("keeps an MCP JSON array of only ids and names whole instead of cutting it", () => {
    const rows = Array.from({ length: 80 }, (_, index) => ({
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
    }));
    const source = JSON.stringify({ content: [{ type: "text", text: JSON.stringify(rows) }] });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(JSON.parse(envelope.content[0].text)).toEqual(rows);
  });
  it("shortens both copies of an MCP result while preserving ids, names and cursors", () => {
    const conversations = Array.from({ length: 9 }, (_, index) => ({
      id: `conversation-${index}`,
      name: `Conversation ${index}`,
      description: "bulky prose ".repeat(1000),
    }));
    const inner = { conversations, nextCursor: "next-page", note: "details ".repeat(1000) };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: inner,
      isError: false,
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(envelope.isError).toBe(false);
    expect(out.length).toBeLessThan(source.length / 10);
    for (const copy of [JSON.parse(envelope.content[0].text), envelope.structuredContent]) {
      expect(copy.nextCursor).toBe(inner.nextCursor);
      expect(
        copy.conversations.map(({ id, name }: { id: string; name: string }) => ({ id, name })),
      ).toEqual(conversations.map(({ id, name }) => ({ id, name })));
      expect(copy.note.length).toBeLessThan(200);
      for (const conversation of copy.conversations) {
        expect(conversation.description.length).toBeLessThan(200);
        expect(conversation.description).toContain("Tool result truncated");
      }
    }
  });
  it("keeps available budget when shortening an MCP envelope with large structuredContent", () => {
    const body = Array.from(
      { length: 600 },
      (_, index) => `Paragraph ${index} with page evidence.`,
    ).join("\n");
    const inner = {
      id: "page-1",
      url: "https://example.test/page-1",
      title: "Architecture notes",
      text: body,
    };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: { ...inner, revision: 2 },
      isError: false,
    });
    const out = shortenToolResultText(source, 12_000);
    const envelope = JSON.parse(out);
    const textCopy = JSON.parse(envelope.content[0].text);
    expect(out.length).toBeLessThanOrEqual(12_000);
    expect(envelope.contextTruncated).toBe(true);
    expect(textCopy.id).toBe("page-1");
    expect(envelope.structuredContent.id).toBe("page-1");
    // Previously `wrap(emptyJsonShell)` still included full structuredContent, collapsing the
    // budget to 128 characters and cutting both copies' text to tiny stubs.
    expect(textCopy.text.length).toBeGreaterThan(2_000);
    expect(envelope.structuredContent.text.length).toBeGreaterThan(2_000);
  });
  it("does not mark an MCP envelope truncated when both copies already fit", () => {
    const inner = { id: "conversation-1", name: "Conversation", note: "brief" };
    const envelope = {
      content: [{ type: "text", text: JSON.stringify(inner) }],
      structuredContent: inner,
    };
    const out = shortenToolResultText(JSON.stringify(envelope), 1024);
    expect(JSON.parse(out)).toEqual(envelope);
    expect(JSON.parse(out).contextTruncated).toBeUndefined();
  });
  it("shortens large MCP outer metadata without cutting routing fields or inner JSON", () => {
    const inner = { id: "conversation-1", name: "Conversation", nextCursor: "next-page" };
    const controls = {
      id: "metadata-1",
      name: "Metadata",
      nextCursor: "metadata-page",
      url: `https://example.com/${"route/".repeat(30)}`,
      path: `/${"folder/".repeat(30)}`,
      status: "success",
      type: "result",
    };
    const source = JSON.stringify({
      content: [{ type: "text", text: JSON.stringify(inner) }],
      _meta: { ...controls, description: "bulky metadata ".repeat(3000) },
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(JSON.parse(envelope.content[0].text)).toMatchObject(inner);
    expect(envelope._meta).toMatchObject(controls);
    expect(envelope._meta.description.length).toBeLessThan(200);
    expect(out.length).toBeLessThan(1024);
  });
  it("shortens a large sibling prose part so the envelope still fits", () => {
    const inner = JSON.stringify({
      id: "conv-1",
      name: "Ada",
      note: "keep ".repeat(50),
    });
    const source = JSON.stringify({
      content: [
        { type: "text", text: inner },
        { type: "text", text: "summary ".repeat(5000) },
      ],
    });
    const out = shortenToolResultText(source, 1024);
    expect(out.length).toBeLessThan(source.length / 5);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.id).toBe("conv-1");
    expect(decoded.name).toBe("Ada");
    expect(envelope.content[1].text.length).toBeLessThan(2000);
  });
  it("leaves non-JSON MCP text to the generic shortener", () => {
    const source = JSON.stringify({ content: [{ type: "text", text: "plain ".repeat(1000) }] });
    const out = shortenToolResultText(source, 512);
    expect(out.length).toBeLessThan(source.length);
  });
  it("marks results shortened after use as read, not unavailable", () => {
    const sources = [
      "file line ".repeat(1500),
      JSON.stringify({ id: "doc-1", body: "config value ".repeat(1000) }),
      JSON.stringify({
        content: [
          { type: "text", text: JSON.stringify({ id: "doc-1", body: "row ".repeat(2000) }) },
        ],
      }),
    ];
    for (const source of sources) {
      const before = shortenToolResultText(source, 1024);
      expect(before).toMatch(/omitted evidence is unavailable|inspect original evidence/);
      const after = shortenToolResultText(source, 1024, {}, { afterUse: true });
      expect(after).toContain("Earlier result shortened after you read it");
      expect(after).toContain("statements made from it stand");
      expect(after).not.toContain("unavailable");
      expect(after).not.toContain("inspect original evidence");
      expect(after.length).toBeLessThan(source.length / 4);
      expect(shortenToolResultText(source, 1024, {}, { afterUse: true })).toBe(after);
    }
  });
  it("preserves an existing after-use marker when shortened again without options", () => {
    const source = shortenToolResultText(
      JSON.stringify({ body: "evidence ".repeat(1000) }),
      1024,
      {},
      { afterUse: true },
    );
    const out = shortenToolResultText(source, 256);
    expect(out.length).toBeLessThan(source.length);
    expect(out).toContain("Earlier result shortened after you read it");
    expect(out).not.toContain("unavailable");
  });
  it("shrinks medium-length fields when shortening after use", () => {
    const source = JSON.stringify({
      id: "doc-1",
      fields: Array.from({ length: 7 }, (_, index) => `${index} ${"evidence ".repeat(24)}`),
    });
    const out = shortenToolResultText(source, 1024, {}, { afterUse: true });
    expect(out.length).toBeLessThan(source.length);
    expect(out).toContain("Earlier result shortened after you read it");
    expect(JSON.parse(out).id).toBe("doc-1");
  });
  it("keeps ids in a JSON text part when the MCP envelope also has other content", () => {
    const names = ["Ada", "Ben", "Cleo"];
    const inner = JSON.stringify({
      conversations: names.map((name, index) => ({
        conversation_id: `conv${index}`,
        name,
        blurb: "padding ".repeat(400),
      })),
    });
    const source = JSON.stringify({
      content: [
        { type: "text", text: inner },
        { type: "resource_link", uri: "mcp://example/conv", name: "conversations" },
      ],
    });
    const out = shortenToolResultText(source, 1024);
    const envelope = JSON.parse(out);
    expect(envelope.contextTruncated).toBe(true);
    expect(envelope.content).toHaveLength(2);
    expect(envelope.content[1]).toEqual({
      type: "resource_link",
      uri: "mcp://example/conv",
      name: "conversations",
    });
    const decoded = JSON.parse(envelope.content[0].text);
    expect(decoded.conversations.map((c: { name: string }) => c.name)).toEqual(names);
    for (const [index, c] of decoded.conversations.entries())
      expect(c.conversation_id).toBe(`conv${index}`);
  });
  it("fails explicitly if mandatory content cannot fit rather than silently losing the request", () => {
    expect(() =>
      selectContext([user("large ".repeat(2000))], { budget, strategy: "retrieval" }),
    ).toThrow(ContextBudgetError);
    expect(() =>
      selectContext([{ role: "toolResult", content: "orphan" }], { budget, strategy: "current" }),
    ).toThrow("Orphaned");
  });
});
describe("cache request metadata", () => {
  const request = {
    accountScope: "synthetic-account",
    connectionId: "connection",
    modelId: "model",
    prefix: providerContextPrefix("stable", [], [user("first")]),
    prefixTokens: 2000,
    capabilities: { scope: "account" as const, retentionMs: 300000, minimumTokens: 1000 },
  };
  it("predicts timing with fake clock and matching appended prefixes", () => {
    let time = 0;
    const tracker = new ContextCacheTracker(() => time);
    expect(tracker.predict(request)).toBe("likely-cold");
    tracker.record(request, 1000);
    time = 10000;
    expect(
      tracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], [user("first"), user("next")]),
      }),
    ).toBe("likely-warm");
    time = 300000;
    expect(tracker.predict(request)).toBe("likely-cold");
  });
  it("uses request-start time even when completion arrives after retention expires", () => {
    let time = 0;
    const tracker = new ContextCacheTracker(() => time);
    const started = tracker.stamp(request);
    time = 300001;
    tracker.record(started, 1000);
    expect(tracker.predict(request)).toBe("likely-cold");
    const next = tracker.stamp(request);
    time += 100;
    tracker.record(next, 1000);
    expect(tracker.predict({ ...request, startedAt: -99999 })).toBe("likely-warm");
    // A late completion from an older request cannot replace the newer start time.
    tracker.record(started, 0);
    expect(tracker.predict(request)).toBe("likely-warm");
  });
  it("does not retain a warm prediction when caching is explicitly disabled", () => {
    const tracker = new ContextCacheTracker(() => 0);
    const disabled = {
      ...request,
      capabilities: { ...request.capabilities, retentionMode: "none" as const },
    };
    tracker.record(disabled, 1000);
    expect(tracker.predict(disabled)).toBe("likely-cold");
  });
  it("does not treat user activity, model/account changes or changed prefixes as cache hits", () => {
    const tracker = new ContextCacheTracker(() => 0);
    tracker.record(request);
    for (const change of [
      { modelId: "other" },
      { accountScope: "other" },
      { connectionId: "other" },
      { prefix: "changed" },
    ]) {
      expect(tracker.predict({ ...request, ...change })).toBe("likely-cold");
    }
    expect(tracker.predict({ ...request, capabilities: undefined })).toBe("unknown");
  });
  it("ignores transient Pi timestamps in prefix fingerprints", () => {
    expect(providerContextPrefix("stable", [], [user("first")])).toEqual(
      providerContextPrefix("stable", [], [{ ...user("first"), timestamp: 999 }]),
    );
  });
  it("fingerprints transcript instruction sections and tool changes", () => {
    const system = {
      role: "system",
      content: "Stable instructions",
      sections: { approval: "Pending" },
      toolsAdded: [{ name: "read_history", parameters: { type: "object" } }],
      toolsRemoved: [{ name: "old_tool" }],
      timestamp: 1,
    };
    const prefix = providerContextPrefix("", [], [system]);
    expect(prefix).toEqual(providerContextPrefix("", [], [{ ...system, timestamp: 2 }]));
    for (const changed of [
      { ...system, sections: { approval: "Granted" } },
      { ...system, toolsAdded: [] },
      { ...system, toolsRemoved: [] },
    ]) {
      expect(providerContextPrefix("", [], [changed])).not.toEqual(prefix);
    }
  });
  it("records observed cache reuse without pretending unknown measurements are zero", () => {
    const tracker = new ContextCacheTracker(() => 0);
    expect(tracker.record(request)).toEqual({ observedReuse: null });
    expect(tracker.record(request, 0)).toEqual({ observedReuse: false });
    expect(tracker.record(request, 1)).toEqual({ observedReuse: true });
  });
  it("skips prefix serialization when the tracker has no live entry for the request scope", () => {
    let serialized = 0;
    const trackedMessages = Array.from({ length: 220 }, (_, index) => ({
      role: "user",
      content: {
        toJSON() {
          serialized += 1;
          return `message-${index}`;
        },
      },
    }));
    const trackedRequest = {
      ...request,
      capabilities: { ...request.capabilities, retentionMode: "short" as const },
      prefix: providerContextPrefix("stable", [], trackedMessages),
    };
    const tracker = new ContextCacheTracker(() => 0, 2);
    expect(tracker.predict(trackedRequest)).toBe("likely-cold");
    expect(serialized).toBe(0);

    // Entries in other scopes (account, connection, model, or retentionMode) must not trigger prefix hashing.
    tracker.record({ ...trackedRequest, accountScope: "other-account", prefix: "other" });
    expect(tracker.predict(trackedRequest)).toBe("likely-cold");
    expect(serialized).toBe(0);

    for (const otherScope of [
      { connectionId: "other-connection" },
      { modelId: "other-model" },
      { capabilities: { ...trackedRequest.capabilities, retentionMode: "long" as const } },
    ]) {
      const scopedTracker = new ContextCacheTracker(() => 0, 2);
      scopedTracker.record({ ...trackedRequest, ...otherScope, prefix: "other" });
      expect(scopedTracker.predict(trackedRequest)).toBe("likely-cold");
      expect(serialized).toBe(0);
    }

    // Evicting the scope's only entry (even after duplicate re-records) must clean up the scope index.
    const evicting = new ContextCacheTracker(() => 0, 1);
    const sameScopeEntry = {
      ...trackedRequest,
      prefix: providerContextPrefix("stable", [], [user("a")]),
    };
    evicting.record(sameScopeEntry);
    evicting.record(sameScopeEntry);
    evicting.record({ ...trackedRequest, modelId: "other-model", prefix: "evicts-prior-scope" });
    expect(evicting.predict(trackedRequest)).toBe("likely-cold");
    expect(serialized).toBe(0);
  });
  it("serializes each message once and predicts in linear time across long transcripts", () => {
    let serialized = 0;
    const makeTracked = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        role: "user",
        content: {
          toJSON() {
            serialized += 1;
            return `msg-${index}`;
          },
        },
      }));
    const tracker = new ContextCacheTracker(() => 0);
    tracker.record({
      ...request,
      prefix: providerContextPrefix("different-system", [], [user("seed")]),
    });

    // Worst-case same-scope miss across >256 messages hashes once for exact lookup
    // and once during the streamed lookback (linear 2N vs quadratic lookback).
    const longMessages = makeTracked(260);
    expect(
      tracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], longMessages),
      }),
    ).toBe("likely-cold");
    expect(serialized).toBeLessThanOrEqual(260 * 2);

    // Warm appended match also stays linear during predict.
    tracker.record({
      ...request,
      prefix: providerContextPrefix("stable", [], longMessages),
    });
    serialized = 0;
    expect(
      tracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], [...longMessages, ...makeTracked(2)]),
      }),
    ).toBe("likely-warm");
    expect(serialized).toBeLessThanOrEqual(262 * 2);

    // Repeated misses on a realistic large transcript stay well inside linear time.
    const heavyMessages = Array.from({ length: 256 }, (_, index) =>
      user(`${index}:${"x".repeat(8_000)}`),
    );
    const heavyMiss = {
      ...request,
      prefix: providerContextPrefix("stable", [], heavyMessages),
    };
    expectLinearTime(() => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        expect(tracker.predict(heavyMiss)).toBe("likely-cold");
      }
    });
  });
  it("matches appended prefixes up to the 256-message lookback window and prefers the longest match", () => {
    let time = 0;
    const tracker = new ContextCacheTracker(() => time, 64);
    const messages = Array.from({ length: 265 }, (_, index) => user(`turn-${index}`));

    tracker.record({
      ...request,
      prefix: providerContextPrefix("stable", [], messages.slice(0, 5)),
    });
    expect(
      tracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], messages.slice(0, 5 + 256)),
      }),
    ).toBe("likely-warm");
    expect(
      tracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], messages.slice(0, 5 + 257)),
      }),
    ).toBe("likely-cold");

    const emptyTracker = new ContextCacheTracker(() => 0);
    emptyTracker.record({
      ...request,
      prefix: providerContextPrefix("stable", [], []),
    });
    expect(
      emptyTracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], messages.slice(0, 256)),
      }),
    ).toBe("likely-warm");
    expect(
      emptyTracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], messages.slice(0, 257)),
      }),
    ).toBe("likely-cold");

    // When both an expired shorter prefix and a warm longer prefix exist, the longest match wins.
    time = 0;
    const recencyTracker = new ContextCacheTracker(() => time);
    recencyTracker.record({
      ...request,
      prefix: providerContextPrefix("stable", [], messages.slice(0, 1)),
    });
    time = 200_000;
    recencyTracker.record({
      ...request,
      prefix: providerContextPrefix("stable", [], messages.slice(0, 2)),
    });
    time = 350_000;
    expect(
      recencyTracker.predict({
        ...request,
        prefix: providerContextPrefix("stable", [], messages.slice(0, 3)),
      }),
    ).toBe("likely-warm");
  });
  it("isolates top-level prefix fields, message edits, retention modes and non-message prefixes", () => {
    const tracker = new ContextCacheTracker(() => 0);
    const shortScoped = {
      ...request,
      capabilities: { ...request.capabilities, retentionMode: "short" as const },
    };
    tracker.record({
      ...shortScoped,
      prefix: { ...providerContextPrefix("stable", [{ name: "a" }], [user("first")]), extra: 1 },
    });
    for (const candidate of [
      {
        prefix: { ...providerContextPrefix("other", [{ name: "a" }], [user("first")]), extra: 1 },
      },
      {
        prefix: { ...providerContextPrefix("stable", [{ name: "b" }], [user("first")]), extra: 1 },
      },
      {
        prefix: { ...providerContextPrefix("stable", [{ name: "a" }], [user("first")]), extra: 2 },
      },
      {
        prefix: {
          ...providerContextPrefix("stable", [{ name: "a" }], [user("edited"), user("next")]),
          extra: 1,
        },
      },
      {
        capabilities: { ...request.capabilities, retentionMode: "long" as const },
        prefix: { ...providerContextPrefix("stable", [{ name: "a" }], [user("first")]), extra: 1 },
      },
    ]) {
      expect(tracker.predict({ ...shortScoped, ...candidate })).toBe("likely-cold");
    }

    const rawTracker = new ContextCacheTracker(() => 0);
    rawTracker.record({ ...request, prefix: null });
    expect(rawTracker.predict({ ...request, prefix: null })).toBe("likely-warm");
    expect(rawTracker.predict({ ...request, prefix: undefined })).toBe("likely-warm");

    const rawPrefixes: unknown[] = [
      "plain-string",
      42,
      ["array-prefix"],
      { systemPrompt: "stable" },
      { systemPrompt: "stable", messages: "not-an-array" },
    ];
    for (const rawPrefix of rawPrefixes) {
      rawTracker.record({ ...request, prefix: rawPrefix });
    }
    for (const rawPrefix of rawPrefixes) {
      expect(rawTracker.predict({ ...request, prefix: rawPrefix })).toBe("likely-warm");
    }
    expect(rawTracker.predict({ ...request, prefix: "different-string" })).toBe("likely-cold");
    expect(
      rawTracker.predict({ ...request, prefix: { systemPrompt: "stable", messages: [] } }),
    ).toBe("likely-cold");

    // Preserve exact JSON serialization equivalence: key order, inherited/non-enumerable
    // messages lookback, sparse/undefined elements, and index keys passed to toJSON.
    const keyOrderTracker = new ContextCacheTracker(() => 0);
    keyOrderTracker.record({
      ...request,
      prefix: { messages: [user("first")], systemPrompt: "s" },
    });
    expect(
      keyOrderTracker.predict({
        ...request,
        prefix: { messages: [user("first"), user("second")], systemPrompt: "s" },
      }),
    ).toBe("likely-warm");
    expect(
      keyOrderTracker.predict({
        ...request,
        prefix: { systemPrompt: "s", messages: [user("first"), user("second")] },
      }),
    ).toBe("likely-cold");

    const inheritedTracker = new ContextCacheTracker(() => 0);
    inheritedTracker.record({
      ...request,
      prefix: { systemPrompt: "s", messages: [user("first")] },
    });
    const inheritedPrefix = Object.create(
      { messages: [user("first"), user("second")] },
      { systemPrompt: { value: "s", enumerable: true } },
    );
    expect(inheritedTracker.predict({ ...request, prefix: inheritedPrefix })).toBe("likely-warm");
    const nonEnumPrefix = { systemPrompt: "s" };
    Object.defineProperty(nonEnumPrefix, "messages", {
      value: [user("first"), user("second")],
      enumerable: false,
    });
    expect(inheritedTracker.predict({ ...request, prefix: nonEnumPrefix })).toBe("likely-warm");
    const emptyInheritedTracker = new ContextCacheTracker(() => 0);
    emptyInheritedTracker.record({
      ...request,
      prefix: { systemPrompt: "s", messages: [] },
    });
    const emptyInherited = Object.create(
      { messages: [] },
      { systemPrompt: { value: "s", enumerable: true } },
    );
    expect(emptyInheritedTracker.predict({ ...request, prefix: emptyInherited })).toBe(
      "likely-cold",
    );

    const elementTracker = new ContextCacheTracker(() => 0);
    // biome-ignore lint/suspicious/noSparseArray: intentional sparse array parity check
    const sparseBase = [undefined, , { toJSON: (key: string) => `idx:${key}` }];
    elementTracker.record({
      ...request,
      prefix: { systemPrompt: "s", messages: sparseBase },
    });
    expect(
      elementTracker.predict({
        ...request,
        prefix: { systemPrompt: "s", messages: [null, null, "idx:2", user("next")] },
      }),
    ).toBe("likely-warm");
    expect(
      elementTracker.predict({
        ...request,
        prefix: { systemPrompt: "s", messages: [null, null, "idx:", user("next")] },
      }),
    ).toBe("likely-cold");

    // Boxed primitives, exact array hits with getters, and non-standard Array.slice/species
    // keep exact JSON/slice parity with the original lookup.
    const boxedTracker = new ContextCacheTracker(() => 0);
    boxedTracker.record({ ...request, prefix: 7 });
    expect(
      boxedTracker.predict({
        ...request,
        prefix: Object.assign(new Number(7), { messages: [user("a")] }),
      }),
    ).toBe("likely-warm");
    const exactArray = [1, 2] as unknown[] & { messages?: unknown[] };
    exactArray.messages = [user("a")];
    Object.defineProperty(exactArray, "boom", {
      enumerable: true,
      get() {
        throw new Error("should not spread before exact hit");
      },
    });
    boxedTracker.record({ ...request, prefix: [1, 2] });
    expect(boxedTracker.predict({ ...request, prefix: exactArray })).toBe("likely-warm");
    const nullProtoArray = Object.assign(Object.setPrototypeOf([1, 2], null), {
      messages: [user("a")],
    });
    expect(boxedTracker.predict({ ...request, prefix: nullProtoArray })).toBe("likely-warm");

    const throwingGetterMessages = ["a"];
    Object.defineProperty(throwingGetterMessages, "slice", {
      get() {
        throw new Error("should not read slice before exact hit");
      },
    });
    const exactHitTracker = new ContextCacheTracker(() => 0);
    exactHitTracker.record({ ...request, prefix: { messages: ["a"] } });
    expect(
      exactHitTracker.predict({ ...request, prefix: { messages: throwingGetterMessages } }),
    ).toBe("likely-warm");

    const customSliceTracker = new ContextCacheTracker(() => 0);
    customSliceTracker.record({ ...request, prefix: { messages: ["visible"] } });
    const customSliceMessages = Object.assign(["visible", "tail"], {
      slice: () => ["stored"],
    });
    expect(
      customSliceTracker.predict({
        ...request,
        prefix: { messages: customSliceMessages },
      }),
    ).toBe("likely-cold");
    const speciesMessages = Object.assign(["visible", "tail"], {
      constructor: {
        [Symbol.species]: class extends Array<unknown> {
          toJSON() {
            return ["species"];
          }
        },
      },
    });
    expect(
      customSliceTracker.predict({
        ...request,
        prefix: { messages: speciesMessages },
      }),
    ).toBe("likely-cold");
  });
  it("evicts the least-recently recorded prefix when maxEntries is exceeded", () => {
    const bounded = new ContextCacheTracker(() => 0, 2);
    const first = { ...request, prefix: providerContextPrefix("a", [], [user("1")]) };
    const second = { ...request, prefix: providerContextPrefix("b", [], [user("1")]) };
    const third = { ...request, prefix: providerContextPrefix("c", [], [user("1")]) };
    bounded.record(first);
    bounded.record(second);
    bounded.record(first);
    bounded.record(third);
    expect(bounded.predict(first)).toBe("likely-warm");
    expect(bounded.predict(second)).toBe("likely-cold");
    expect(bounded.predict(third)).toBe("likely-warm");
  });
});

// Reference counts measured offline with cl100k, o200k, Llama 3, Qwen 2.5 and Mistral's
// original tokenizer: the fewest and most tokens any of them used for the sample.
const tokenizedSamples = [
  {
    name: "prose",
    text: "You are a helpful assistant for a small bakery. Answer customer questions about opening hours, prices, allergens and custom cake orders. Keep replies short and friendly, and never promise a delivery time you cannot confirm.\n\nWhen someone asks for a custom cake, collect the date they need it, the number of guests, any dietary restrictions, and the flavor they prefer. Repeat the details back before you save the order, and ask them to confirm. If the requested date is less than three days away, explain that rush orders cost extra and need approval from the owner.",
    fewest: 111,
    most: 119,
  },
  {
    name: "code",
    text: "export function retryDelay(attempt: number, baseMs = 500): number {\n  // Exponential backoff with a ceiling, so a flaky provider is not hammered.\n  const capped = Math.min(attempt, 6);\n  const jitter = (attempt * 37) % 100;\n  return baseMs * 2 ** capped + jitter;\n}\n\nfor (const [index, item] of items.entries()) {\n  if (!item.ready) continue;\n  results.push({ id: item.id, position: index, label: item.name.trim() });\n}\n",
    fewest: 116,
    most: 148,
  },
  {
    name: "a JSON tool schema",
    text: JSON.stringify({
      name: "ask_user",
      description:
        "Ask the user one short multiple-choice question with tappable options, then wait for their selection. Use this instead of asking them to type when two to four concise choices are enough.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", maxLength: 240 },
          options: {
            type: "array",
            items: { type: "string", minLength: 1, maxLength: 80 },
            minItems: 2,
            maxItems: 4,
            uniqueItems: true,
          },
        },
        required: ["question", "options"],
      },
    }),
    fewest: 106,
    most: 125,
  },
  {
    name: "Chinese",
    text: "订阅凭据已安全存储。\n添加要监视的文件或文件夹\n请在设置中添加模型后再使用。\n添加通行密钥以更快登录？\n为此一次性任务添加运行时间。\n请填写服务器名称。\n添加触发器以运行此例程。\n请填写 HTTPS 服务器 URL。",
    fewest: 61,
    most: 104,
  },
  {
    name: "Japanese",
    text: "サブスクリプションの認証情報は安全に保存されています。\nアクセストークン（任意）\nアカウントのデフォルト\n実行するコマンドを追加\n監視するファイルまたはフォルダーを追加\nこれを使用するには、設定でモデルを追加してください。",
    fewest: 68,
    most: 114,
  },
  {
    name: "Russian",
    text: "Учётные данные подписки надежно сохранены.\nО пространствах\nТокен доступа (необязательно)\nУчетная запись по умолчанию\nЯрлык аккаунта\nДействия для пространства",
    fewest: 44,
    most: 72,
  },
  {
    name: "hex digests",
    text: "a5bb10eb6bdc95823faeb67d6545b23e0f9ab45fc9ec31eba52c13dfaff8ade7 0899cd856fba9b131050135138cd87c5e5222f0a0657b94730901988d5cabdbb 2be9fec91c2c7e4b40fedb0d2bf11da0f6fe4a7047946e3bd492a7377e7c6154 73014671303fd8235351b0a5e8aa8c6c6d19caf70d0d13900454afde0083d2a4",
    fewest: 154,
    most: 227,
  },
];
describe("text token estimate", () => {
  it.each(tokenizedSamples)(
    "stays near the least efficient tokenizer for $name",
    ({ text, fewest, most }) => {
      const estimate = estimateTextTokens(text);
      expect(estimate).toBeGreaterThanOrEqual(Math.floor(most * 0.9));
      expect(estimate).toBeLessThanOrEqual(Math.ceil(most * 1.5));
      expect(estimate).toBeLessThanOrEqual(fewest * 2.1);
      expect(estimate).toBeLessThanOrEqual(Buffer.byteLength(text, "utf8"));
    },
  );
  it("counts UTF-16 units instead of bytes", () => {
    const prose = tokenizedSamples[0]!.text;
    expect(estimateTextTokens(prose)).toBeLessThan(Buffer.byteLength(prose, "utf8") / 3);
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("🙂🙂")).toBe(5);
  });
});
