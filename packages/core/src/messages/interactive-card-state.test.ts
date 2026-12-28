import { describe, expect, it } from "vitest";
import { resolveInteractiveCardState } from "./interactive-card-state.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");

describe("resolveInteractiveCardState", () => {
  it("resolves ask cards from block flags and waiting_input run status", () => {
    const openAsk = { kind: "ask" as const, text: "Approve?", status: "pending" as const };
    expect(
      resolveInteractiveCardState(openAsk, { runId: "r1", runStatus: "waiting_input", nowMs: NOW }),
    ).toBe("pending");
    for (const runStatus of ["queued", "leased", "running", "completed", "failed", "cancelled"]) {
      expect(resolveInteractiveCardState(openAsk, { runId: "r1", runStatus, nowMs: NOW })).toBe(
        "ended",
      );
    }
    expect(resolveInteractiveCardState(openAsk, { runId: null, runStatus: null, nowMs: NOW })).toBe(
      "ended",
    );
    expect(
      resolveInteractiveCardState(
        { ...openAsk, status: "answered", answer: "yes" },
        { runId: "r1", runStatus: "waiting_input", nowMs: NOW },
      ),
    ).toBe("answered");
    expect(
      resolveInteractiveCardState(
        { ...openAsk, expired: true },
        { runId: "r1", runStatus: "waiting_input", nowMs: NOW },
      ),
    ).toBe("expired");
    expect(
      resolveInteractiveCardState(
        { ...openAsk, dismissed: true },
        { runId: "r1", runStatus: "waiting_input", nowMs: NOW },
      ),
    ).toBe("dismissed");
  });

  it("resolves tool_question cards from status, expiresAt, and active run status", () => {
    const base = {
      kind: "tool_question" as const,
      question: { source: "mcp", message: "Region?", fields: [] },
      status: "pending" as const,
      expiresAt: "2026-12-28T12:30:00.000Z",
      publicKey: "pk",
    };
    expect(
      resolveInteractiveCardState(base, { runId: "r1", runStatus: "running", nowMs: NOW }),
    ).toBe("pending");
    expect(
      resolveInteractiveCardState(base, {
        runId: "r1",
        runStatus: "running",
        nowMs: Date.parse("2026-12-28T12:30:00.000Z"),
      }),
    ).toBe("expired");
    expect(
      resolveInteractiveCardState(base, { runId: "r1", runStatus: "completed", nowMs: NOW }),
    ).toBe("ended");
    expect(
      resolveInteractiveCardState(
        { ...base, status: "accepted" },
        { runId: "r1", runStatus: "running", nowMs: NOW },
      ),
    ).toBe("answered");
    expect(
      resolveInteractiveCardState(
        { ...base, status: "declined" },
        { runId: "r1", runStatus: "running", nowMs: NOW },
      ),
    ).toBe("dismissed");
  });

  it("resolves choice, mcp_approval, and app_connect cards", () => {
    const ctx = { runId: null, runStatus: null, nowMs: NOW };
    expect(
      resolveInteractiveCardState(
        { kind: "choice", question: "Pick?", options: [{ id: "a", letter: "A", label: "One" }] },
        ctx,
      ),
    ).toBe("pending");
    expect(
      resolveInteractiveCardState(
        {
          kind: "choice",
          question: "Pick?",
          options: [{ id: "a", letter: "A", label: "One" }],
          answerId: "_dismissed",
        },
        ctx,
      ),
    ).toBe("dismissed");
    expect(
      resolveInteractiveCardState(
        {
          kind: "mcp_approval",
          name: "CRM",
          serverId: "s1",
          transport: "streamable_http",
          endpoint: "https://example.com",
          needsOAuth: false,
          status: "connected",
        },
        ctx,
      ),
    ).toBe("answered");
    expect(
      resolveInteractiveCardState(
        {
          kind: "app_connect",
          provider: "google",
          name: "Drive",
          description: "Files",
          logo: null,
          status: "pending",
        },
        ctx,
      ),
    ).toBe("pending");
    expect(resolveInteractiveCardState({ kind: "text", text: "Hello" }, ctx)).toBeNull();
  });
});
