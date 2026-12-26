import { APPROVAL_RULES_CHANGED } from "@rakazo/contracts";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../database/client.js";
import {
  findAutoReviewPreference,
  listApprovalRules,
  listRunApprovalRules,
  removeApprovalRule,
  saveApprovalRule,
  saveAutoReviewPreference,
  saveStandingApproval,
} from "./approval-settings.js";

const scope = { userId: "user", spaceId: "space" };
const rule = { effect: "always_allow", matchKind: "tool", matchValue: "send" };

function confirmationsClient({ overridden = false, restricted = false } = {}) {
  const table = () => ({
    findMany: vi.fn().mockResolvedValue([]),
    findUnique: vi.fn().mockResolvedValue(null),
    upsert: vi.fn().mockResolvedValue({ id: "row" }),
    deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
  });
  const tables = {
    actionApprovalRule: table(),
    userActionApprovalRule: table(),
    botActionApprovalRule: table(),
    actionAutoReviewPreference: table(),
    userActionAutoReviewPreference: table(),
  };
  const spaceSettingOverride = {
    findUnique: vi.fn().mockResolvedValue(overridden ? { setting: "confirmations" } : null),
  };
  const prisma = {
    ...tables,
    space: {
      findUniqueOrThrow: async () => ({
        organization: { allowNeverAsk: !restricted, allowPermanentApprovals: !restricted },
      }),
    },
    spaceSettingOverride,
    $queryRaw: vi.fn().mockResolvedValue([{ locked: 1 }]),
  } as unknown as PrismaClient;
  return { prisma, ...tables, spaceSettingOverride };
}

describe("approval rules", () => {
  it.each([false, true])(
    "enforces organization limits without deleting stricter rules (override: %s)",
    async (overridden) => {
      const client = confirmationsClient({ overridden, restricted: true });
      const rules = overridden ? client.actionApprovalRule : client.userActionApprovalRule;
      const preferences = overridden
        ? client.actionAutoReviewPreference
        : client.userActionAutoReviewPreference;
      const block = { ...rule, matchValue: "delete", effect: "deny" };
      const never = { enabled: true, skipApprovals: true };
      const ask = { enabled: false, skipApprovals: false, awayMode: null };
      preferences.findUnique.mockResolvedValue(never);
      rules.findMany.mockResolvedValue([rule, block]);
      await expect(listApprovalRules(client.prisma, scope)).resolves.toEqual([block]);
      await expect(findAutoReviewPreference(client.prisma, scope)).resolves.toEqual(ask);
      await expect(
        saveAutoReviewPreference(client.prisma, scope, never, ask),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(
        saveAutoReviewPreference(client.prisma, scope, { awayMode: "never" }, ask),
      ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      await expect(saveStandingApproval(client.prisma, scope, rule)).rejects.toMatchObject({
        kind: "FORBIDDEN",
      });
      expect(rules.deleteMany).not.toHaveBeenCalled();
      expect(preferences.upsert).not.toHaveBeenCalled();
    },
  );

  it("add one bot's rules to the copy that applies, within the organization's limits", async () => {
    const account = { id: "account", ...rule, effect: "deny" };
    const forBot = [
      { id: "allow", ...rule },
      { id: "ask", ...rule, matchValue: "delete", effect: "require_approval" },
    ];
    for (const restricted of [false, true]) {
      const client = confirmationsClient({ restricted });
      client.userActionApprovalRule.findMany.mockResolvedValue([account]);
      client.botActionApprovalRule.findMany.mockResolvedValue(forBot);
      await expect(
        listRunApprovalRules(client.prisma, { ...scope, botId: "bot" }),
      ).resolves.toEqual([
        account,
        ...forBot.slice(restricted ? 1 : 0).map((row) => ({ ...row, forBot: true })),
      ]);
      expect(client.botActionApprovalRule.findMany).toHaveBeenCalledWith({
        where: { ...scope, botId: "bot" },
        orderBy: { createdAt: "asc" },
      });
    }
    const client = confirmationsClient({ restricted: true });
    await expect(
      saveApprovalRule(client.prisma, scope, rule, { botId: "bot" }),
    ).rejects.toMatchObject({ kind: "FORBIDDEN" });
    expect(client.botActionApprovalRule.upsert).not.toHaveBeenCalled();
  });

  it("follow the account when the Space has no override", async () => {
    const client = confirmationsClient();

    await listApprovalRules(client.prisma, scope);
    await saveApprovalRule(client.prisma, scope, rule);
    await removeApprovalRule(client.prisma, scope, "rule-1");

    expect(client.userActionApprovalRule.findMany).toHaveBeenCalledWith({
      where: { userId: "user" },
      orderBy: { createdAt: "asc" },
    });
    expect(client.userActionApprovalRule.upsert).toHaveBeenCalledWith({
      where: { userId_effect_matchKind_matchValue: { userId: "user", ...rule } },
      create: { userId: "user", ...rule },
      update: {},
    });
    expect(client.userActionApprovalRule.deleteMany).toHaveBeenCalledWith({
      where: { id: "rule-1", userId: "user" },
    });
    expect(client.actionApprovalRule.findMany).not.toHaveBeenCalled();
    expect(client.actionApprovalRule.upsert).not.toHaveBeenCalled();
    expect(client.actionApprovalRule.deleteMany).not.toHaveBeenCalled();
  });

  it("replace every other rule for the same match, including case variants", async () => {
    const client = confirmationsClient();
    client.userActionApprovalRule.findMany.mockResolvedValueOnce([
      { id: "same", effect: "always_allow", matchValue: "send" },
      { id: "upper", effect: "always_allow", matchValue: "SEND" },
      { id: "ask", effect: "require_approval", matchValue: "Send" },
      { id: "other", effect: "always_allow", matchValue: "send_email" },
    ]);

    await saveApprovalRule(client.prisma, scope, rule);

    expect(client.userActionApprovalRule.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["upper", "ask"] } },
    });
  });

  it("refuse to replace a rule that asks about every site when a card allows every site", async () => {
    const everySite = { matchKind: "site", matchValue: "*" };
    const asking = confirmationsClient();
    asking.userActionApprovalRule.findMany.mockResolvedValue([
      { id: "rule", effect: "require_approval", ...everySite },
    ]);
    await expect(saveStandingApproval(asking.prisma, scope, everySite)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(asking.userActionApprovalRule.deleteMany).not.toHaveBeenCalled();

    const allowing = confirmationsClient();
    allowing.userActionApprovalRule.findMany.mockResolvedValue([
      { id: "rule", effect: "always_allow", ...everySite },
    ]);
    await saveStandingApproval(allowing.prisma, scope, everySite);
    expect(allowing.userActionApprovalRule.upsert).toHaveBeenCalledTimes(1);
  });

  it("lock, compare and save by the match value as its row stores it", async () => {
    const client = confirmationsClient();
    const stored = { ...rule, matchValue: "a\uFFFDb" };

    await saveApprovalRule(client.prisma, scope, { ...rule, matchValue: "a\u0000b" });

    // The member's settings row lock is the first raw query; the rule's own lock is the second.
    const lock = vi.mocked(client.prisma.$queryRaw).mock.calls[1]?.[0] as { values: unknown[] };
    expect(lock.values).toEqual(["approval-rule:account:user:tool:a\uFFFDb"]);
    expect(client.userActionApprovalRule.upsert).toHaveBeenCalledWith({
      where: { userId_effect_matchKind_matchValue: { userId: "user", ...stored } },
      create: { userId: "user", ...stored },
      update: {},
    });
  });

  it("save a command for one bot as the account's is saved, never a wrapper it may always run", async () => {
    const client = confirmationsClient();
    const target = { botId: "bot" };
    const command = { matchKind: "command", matchValue: "  Git   PUSH " };
    await saveApprovalRule(client.prisma, scope, { ...command, effect: "always_allow" }, target);
    const stored = {
      botId: "bot",
      userId: "user",
      effect: "always_allow",
      matchKind: "command",
      matchValue: "git push",
    };
    expect(client.botActionApprovalRule.upsert).toHaveBeenCalledExactlyOnceWith({
      where: { botId_userId_effect_matchKind_matchValue: stored },
      create: { spaceId: "space", ...stored },
      update: {},
    });
    for (const matchValue of ["bash", "git", "rm x; ls"])
      await expect(
        saveApprovalRule(
          client.prisma,
          scope,
          { effect: "always_allow", matchKind: "command", matchValue },
          target,
        ),
      ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    expect(client.userActionApprovalRule.upsert).not.toHaveBeenCalled();
  });

  it("use the Space's own copy when it overrides confirmations", async () => {
    const client = confirmationsClient({ overridden: true });

    await listApprovalRules(client.prisma, scope);
    await saveApprovalRule(client.prisma, scope, rule);
    await removeApprovalRule(client.prisma, scope, "rule-1");

    const owner = { spaceId: "space", createdByUserId: "user" };
    expect(client.actionApprovalRule.findMany).toHaveBeenCalledWith({
      where: owner,
      orderBy: { createdAt: "asc" },
    });
    expect(client.actionApprovalRule.upsert).toHaveBeenCalledWith({
      where: { spaceId_createdByUserId_effect_matchKind_matchValue: { ...owner, ...rule } },
      create: { ...owner, ...rule },
      update: {},
    });
    expect(client.actionApprovalRule.deleteMany).toHaveBeenCalledWith({
      where: { id: "rule-1", ...owner },
    });
    expect(client.userActionApprovalRule.findMany).not.toHaveBeenCalled();
  });

  it("act on the named copy whatever applies in the Space", async () => {
    const client = confirmationsClient({ overridden: true });

    await listApprovalRules(client.prisma, scope, "account");

    expect(client.spaceSettingOverride.findUnique).not.toHaveBeenCalled();
    expect(client.userActionApprovalRule.findMany).toHaveBeenCalled();
    expect(client.actionApprovalRule.findMany).not.toHaveBeenCalled();
  });

  it("rejects a requested scope that disagrees with the displayed target", async () => {
    const client = confirmationsClient({ overridden: true });

    await expect(
      saveApprovalRule(client.prisma, scope, rule, "account", {
        scope: "space",
        spaceId: scope.spaceId,
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", code: APPROVAL_RULES_CHANGED });
  });

  it("rejects saving always_allow for a renamed MCP continuation while allowing deny", async () => {
    const client = confirmationsClient();

    await expect(
      saveApprovalRule(client.prisma, scope, {
        effect: "always_allow",
        matchKind: "tool",
        matchValue: "installed__install-1__resume",
      }),
    ).rejects.toMatchObject({ kind: "BAD_REQUEST" });
    expect(client.userActionApprovalRule.upsert).not.toHaveBeenCalled();

    await saveApprovalRule(client.prisma, scope, {
      effect: "deny",
      matchKind: "tool",
      matchValue: "installed__install-1__resume",
    });
    expect(client.userActionApprovalRule.upsert).toHaveBeenCalledTimes(1);
  });

  it("rejects resetting a displayed rule that no longer exists", async () => {
    const client = confirmationsClient({ overridden: true });
    client.actionApprovalRule.deleteMany.mockResolvedValueOnce({ count: 0 });

    await expect(
      removeApprovalRule(client.prisma, scope, "rule-1", undefined, {
        scope: "space",
        spaceId: scope.spaceId,
      }),
    ).rejects.toMatchObject({ kind: "CONFLICT", code: APPROVAL_RULES_CHANGED });
  });
});

describe("auto review", () => {
  it("refuses a mode change when the Space no longer uses its own approvals", async () => {
    const client = confirmationsClient();
    await expect(
      saveAutoReviewPreference(
        client.prisma,
        scope,
        { enabled: true },
        { enabled: false, skipApprovals: false },
        "space",
        { scope: "space", spaceId: scope.spaceId },
      ),
    ).rejects.toMatchObject({ kind: "CONFLICT", code: APPROVAL_RULES_CHANGED });
    expect(client.actionAutoReviewPreference.upsert).not.toHaveBeenCalled();
    expect(client.userActionAutoReviewPreference.upsert).not.toHaveBeenCalled();
  });

  it("reads and writes the account's choice when the Space follows it", async () => {
    const client = confirmationsClient();
    client.userActionAutoReviewPreference.findUnique.mockResolvedValue({
      enabled: true,
      skipApprovals: false,
    });

    await expect(findAutoReviewPreference(client.prisma, scope)).resolves.toEqual({
      enabled: true,
      skipApprovals: false,
      awayMode: null,
    });
    await saveAutoReviewPreference(
      client.prisma,
      scope,
      { skipApprovals: true, awayMode: "ask" },
      { enabled: false, skipApprovals: false, awayMode: null },
    );

    expect(client.userActionAutoReviewPreference.upsert).toHaveBeenCalledWith({
      where: { userId: "user" },
      create: { userId: "user", enabled: false, skipApprovals: true, awayMode: "ask" },
      update: { skipApprovals: true, awayMode: "ask" },
    });
    expect(client.actionAutoReviewPreference.findUnique).not.toHaveBeenCalled();
    expect(client.actionAutoReviewPreference.upsert).not.toHaveBeenCalled();
  });

  it("locks the account's approvals after the member's settings and before writing its mode", async () => {
    const client = confirmationsClient();

    await saveAutoReviewPreference(
      client.prisma,
      scope,
      { skipApprovals: true },
      { enabled: false, skipApprovals: false },
    );

    const locks = vi.mocked(client.prisma.$queryRaw).mock;
    const locked = (text: string) =>
      locks.calls.findIndex((call) => JSON.stringify(call[0]).includes(text));
    expect(locked("space_members")).toBeGreaterThanOrEqual(0);
    expect(locked("space_members")).toBeLessThan(locked("approval-account"));
    expect(locks.invocationCallOrder[locked("approval-account")]).toBeLessThan(
      client.userActionAutoReviewPreference.upsert.mock.invocationCallOrder[0]!,
    );
  });

  it("writes the Space's own choice when asked for the Space", async () => {
    const client = confirmationsClient();

    await saveAutoReviewPreference(
      client.prisma,
      scope,
      { enabled: true },
      { enabled: false, skipApprovals: false },
      "space",
    );

    expect(client.actionAutoReviewPreference.upsert).toHaveBeenCalledWith({
      where: { spaceId_userId: { spaceId: "space", userId: "user" } },
      create: { spaceId: "space", userId: "user", enabled: true, skipApprovals: false },
      update: { enabled: true },
    });
    expect(client.userActionAutoReviewPreference.upsert).not.toHaveBeenCalled();
  });
});
