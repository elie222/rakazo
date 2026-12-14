import { describe, expect, it } from "vitest";
import {
  isAnsweredOnResumeCall,
  isAnsweredOnResumeResult,
} from "../../runs/turn/answered-on-resume.js";

const ask = { question: "Which plan?", options: ["Basic", "Pro"] };

describe("isAnsweredOnResumeCall", () => {
  it("keeps a direct question or takeover answered, and every other direct call runnable", () => {
    expect(isAnsweredOnResumeCall({ name: "ask_user", arguments: ask })).toBe(true);
    expect(
      isAnsweredOnResumeCall({ name: "request_takeover", arguments: { reason: "Sign in" } }),
    ).toBe(true);
    expect(isAnsweredOnResumeCall({ name: "list_files", arguments: { path: "notes" } })).toBe(
      false,
    );
  });

  it("treats use_tool as answered only when it names a question or takeover", () => {
    expect(
      isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: "ask_user", arguments: ask } }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "request_takeover", arguments: { reason: "Sign in" } },
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "list_files", arguments: { path: "notes" } },
      }),
    ).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: "ask_user" } })).toBe(
      true,
    );
  });

  it("reads the wrapped name from JSON text, including when the inner arguments are JSON text", () => {
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify({ name: "ask_user", arguments: ask }),
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify(JSON.stringify({ name: "request_takeover", arguments: {} })),
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: { name: "ask_user", arguments: JSON.stringify(ask) },
      }),
    ).toBe(true);
    expect(
      isAnsweredOnResumeCall({
        name: "use_tool",
        arguments: JSON.stringify({ name: "list_files", arguments: { path: "notes" } }),
      }),
    ).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: "not json" })).toBe(false);
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: { name: 7 } })).toBe(false);
    const inherited = Object.create({ name: "ask_user" }) as { name?: string };
    expect(isAnsweredOnResumeCall({ name: "use_tool", arguments: inherited })).toBe(false);
  });
});

describe("isAnsweredOnResumeResult", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "wrapped-ask",
          name: "use_tool",
          arguments: { name: "ask_user", arguments: JSON.stringify(ask) },
        },
        {
          type: "toolCall",
          id: "wrapped-list",
          name: "use_tool",
          arguments: JSON.stringify({ name: "list_files", arguments: { path: "notes" } }),
        },
      ],
    },
  ];

  it("recognises a direct result by its tool name", () => {
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "ask_user" }, [])).toBe(true);
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "request_takeover" }, [])).toBe(
      true,
    );
    expect(isAnsweredOnResumeResult({ role: "toolResult", toolName: "list_files" }, [])).toBe(
      false,
    );
    expect(isAnsweredOnResumeResult({ role: "user" }, messages)).toBe(false);
  });

  it("recognises a use_tool result only when that call wrapped a question or takeover", () => {
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "wrapped-ask" },
        messages,
      ),
    ).toBe(true);
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "wrapped-list" },
        messages,
      ),
    ).toBe(false);
    expect(
      isAnsweredOnResumeResult(
        { role: "toolResult", toolName: "use_tool", toolCallId: "missing" },
        messages,
      ),
    ).toBe(false);
  });
});
