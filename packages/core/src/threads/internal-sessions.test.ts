import { describe, expect, it } from "vitest";
import type { InternalSession } from "./internal-sessions.js";
import {
  createInternalSessionKey,
  scopeMessagesToInternalSession,
  selectInternalSession,
} from "./internal-sessions.js";

const SESSIONS: InternalSession[] = [
  {
    id: "sess-inv-old",
    topicKey: "supplier-invoice-42",
    label: "Supplier Invoice #42",
    lastActiveAt: "2026-12-20T10:00:00Z",
  },
  {
    id: "sess-inv-new",
    topicKey: "supplier-invoice-42",
    label: "Supplier Invoice #42",
    lastActiveAt: "2026-12-28T10:00:00Z",
  },
  {
    id: "sess-archived",
    topicKey: "old-tax-audit",
    label: "Old Tax Audit",
    lastActiveAt: "2026-12-01T10:00:00Z",
    archived: true,
  },
];

describe("internal sessions", () => {
  it("normalizes topic labels into kebab-case keys", () => {
    expect(createInternalSessionKey("  Supplier Invoice #42!  ")).toBe("supplier-invoice-42");
    expect(createInternalSessionKey("---")).toBe("");
  });

  it("resumes by explicit id or most recent matching topic key and skips archived sessions", () => {
    expect(selectInternalSession(SESSIONS, { sessionId: "sess-inv-old" })).toEqual({
      action: "resume",
      session: SESSIONS[0],
    });
    expect(selectInternalSession(SESSIONS, { topic: "Supplier Invoice #42" })).toEqual({
      action: "resume",
      session: SESSIONS[1],
    });
    expect(selectInternalSession(SESSIONS, { sessionId: "sess-archived" })).toEqual({
      action: "direct",
    });
    expect(
      selectInternalSession(SESSIONS, {
        topic: "Customer Payment Q4",
        createIfMissing: false,
      }),
    ).toEqual({ action: "direct" });
    expect(
      selectInternalSession(SESSIONS, {
        topic: "Customer Payment Q4",
        createIfMissing: true,
      }),
    ).toEqual({
      action: "create",
      topicKey: "customer-payment-q4",
      label: "Customer Payment Q4",
    });
  });

  it("scopes messages strictly to the selected session plus explicitly shared context", () => {
    const messages = [
      { id: "m1", internalSessionId: "sess-a" },
      { id: "m2", internalSessionId: "sess-b" },
      { id: "m3", internalSessionId: null, shared: true },
      { id: "m4", internalSessionId: null },
    ];
    expect(scopeMessagesToInternalSession(messages, "sess-a").map((m) => m.id)).toEqual([
      "m1",
      "m3",
    ]);
    expect(scopeMessagesToInternalSession(messages, null).map((m) => m.id)).toEqual(["m3", "m4"]);
  });
});
