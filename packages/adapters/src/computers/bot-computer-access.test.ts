import { describe, expect, it } from "vitest";
import type { BotComputerGrant } from "./bot-computer-access.js";
import { evaluateBotComputerAccess, filterGrantedComputers } from "./bot-computer-access.js";

const now = new Date("2026-12-30T04:00:00.000Z");

const baseGrant: BotComputerGrant = {
  id: "grant-1",
  botId: "bot-a",
  computerId: "mac-1",
  actions: ["use"],
};

function check(overrides: Partial<Parameters<typeof evaluateBotComputerAccess>[0]> = {}) {
  return evaluateBotComputerAccess({
    botId: "bot-a",
    computerId: "mac-1",
    action: "use",
    deploymentEnabled: true,
    isolationPassed: true,
    online: true,
    isInteractiveChat: true,
    grants: [baseGrant],
    now,
    ...overrides,
  });
}

describe("evaluateBotComputerAccess", () => {
  it("allows access when an active grant covers bot, machine, and action", () => {
    expect(check()).toEqual({ allowed: true, reason: "allowed", grantId: "grant-1" });
    expect(check({ action: "use", grants: [{ ...baseGrant, actions: ["operate"] }] })).toEqual({
      allowed: true,
      reason: "allowed",
      grantId: "grant-1",
    });
  });

  it("denies by default and reports deployment, isolation, and offline failures", () => {
    expect(check({ grants: [] })).toEqual({ allowed: false, reason: "no_grant" });
    expect(check({ deploymentEnabled: false })).toEqual({
      allowed: false,
      reason: "deployment_disabled",
    });
    expect(check({ isolationPassed: false })).toEqual({
      allowed: false,
      reason: "isolation_failed",
    });
    expect(check({ online: false })).toEqual({ allowed: false, reason: "machine_offline" });
  });

  it("enforces revocation, expiry, action level, and interactive-chat condition", () => {
    expect(check({ grants: [{ ...baseGrant, revokedAt: "2026-12-29T00:00:00.000Z" }] })).toEqual({
      allowed: false,
      reason: "grant_revoked",
    });
    expect(check({ grants: [{ ...baseGrant, expiresAt: "2026-12-30T03:59:59.000Z" }] })).toEqual({
      allowed: false,
      reason: "grant_expired",
    });
    expect(check({ action: "operate" })).toEqual({
      allowed: false,
      reason: "action_not_granted",
    });
    expect(
      check({
        isInteractiveChat: false,
        grants: [{ ...baseGrant, interactiveChatOnly: true }],
      }),
    ).toEqual({ allowed: false, reason: "interactive_chat_required" });
  });
});

describe("filterGrantedComputers", () => {
  it("hides ungranted and offline computers", () => {
    const visible = filterGrantedComputers({
      botId: "bot-a",
      computers: [
        { id: "mac-1", online: true },
        { id: "mac-2", online: true },
        { id: "linux-1", online: false },
      ],
      grants: [
        baseGrant,
        { id: "grant-2", botId: "bot-a", computerId: "linux-1", actions: ["operate"] },
      ],
      deploymentEnabled: true,
      isolationPassed: true,
      isInteractiveChat: true,
      now,
    });
    expect(visible).toEqual([{ id: "mac-1", online: true }]);
  });
});
