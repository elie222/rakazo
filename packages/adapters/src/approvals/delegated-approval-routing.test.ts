import { describe, expect, it } from "vitest";
import { resolveDelegatedApprovalTarget } from "./delegated-approval-routing.js";

describe("resolveDelegatedApprovalTarget", () => {
  const base = {
    requestId: "req-1",
    executingBotId: "bot-specialist",
    executingBotName: "Specialist",
    executingThreadId: "thread-specialist",
    originThreadId: "thread-chief",
    originUserCanApprove: true,
  };

  it("routes the approval card to the originating chat when authorized", () => {
    expect(resolveDelegatedApprovalTarget(base)).toEqual({
      requestId: "req-1",
      displayThreadId: "thread-chief",
      executingThreadId: "thread-specialist",
      executingBotId: "bot-specialist",
      executingBotName: "Specialist",
      isDelegated: true,
    });
  });

  it("falls back to the executing chat when unauthorized, missing, or same thread", () => {
    expect(resolveDelegatedApprovalTarget({ ...base, originUserCanApprove: false })).toMatchObject({
      displayThreadId: "thread-specialist",
      isDelegated: false,
    });
    expect(resolveDelegatedApprovalTarget({ ...base, originThreadId: null })).toMatchObject({
      displayThreadId: "thread-specialist",
      isDelegated: false,
    });
    expect(
      resolveDelegatedApprovalTarget({ ...base, originThreadId: "thread-specialist" }),
    ).toMatchObject({
      displayThreadId: "thread-specialist",
      isDelegated: false,
    });
  });
});
