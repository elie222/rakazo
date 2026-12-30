import type * as Db from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { revokeUserDevices } from "../auth/user-devices.js";
import type { AccountStatusDeps } from "./account-status.js";
import { endDeactivatedAccess, setAccountActive } from "./account-status.js";

vi.mock("@rakazo/db", async (original) => ({
  ...(await original<typeof Db>()),
  cancelDeactivatedAccountRuns: vi.fn(
    async (_prisma: unknown, events: { notify(threadId: string, seq: number): Promise<void> }) => {
      await events.notify("thread-1", 4);
      return 1;
    },
  ),
  leaveInvitedSpaces: vi.fn(
    async (_prisma: unknown, _userId: string, onDeparture: (d: { spaceId: string }) => unknown) => {
      await onDeparture({ spaceId: "space-2" });
      return [];
    },
  ),
}));

describe("ending a deactivated account's access", () => {
  it("tries every step when one fails, then reports the failure", async () => {
    const calls: string[] = [];
    const step = (name: string, fail = false) =>
      vi.fn(async () => {
        calls.push(name);
        if (fail) throw new Error(`${name} failed`);
        return { count: 0 };
      });
    const deps = {
      prisma: {
        session: { deleteMany: step("sessions", true) },
        desktopPushDevice: { deleteMany: step("desktop pushes") },
        callPushDevice: { deleteMany: step("call pushes") },
        messagingLinkCode: { deleteMany: step("link codes") },
        pageApp: { deleteMany: step("page apps") },
        oauthConsent: { deleteMany: step("oauth consents") },
        oauthRefreshToken: { deleteMany: step("oauth refresh tokens") },
        oauthAccessToken: { deleteMany: step("oauth access tokens") },
        bot: { updateMany: step("screens") },
        userDevice: { findMany: vi.fn(async () => []) },
      },
      devices: { prisma: { userDevice: { findMany: vi.fn(async () => []) } }, devices: {} },
      pushTokens: { remove: step("pushes") },
      events: { notify: step("notify") },
      afterDeparture: step("left space-2"),
    } as unknown as AccountStatusDeps;

    await expect(endDeactivatedAccess(deps, "user-1")).rejects.toThrow(AggregateError);
    expect(calls).toEqual([
      "sessions",
      "pushes",
      "desktop pushes",
      "call pushes",
      "link codes",
      "page apps",
      "oauth consents",
      "oauth refresh tokens",
      "oauth access tokens",
      "screens",
      "left space-2",
      "notify",
    ]);
  });

  it("revokes page apps and MCP OAuth grants when reactivating an account", async () => {
    const deleteMany = () => vi.fn(async () => ({ count: 1 }));
    const sessionDeleteMany = deleteMany();
    const pageAppDeleteMany = deleteMany();
    const oauthConsentDeleteMany = deleteMany();
    const oauthRefreshTokenDeleteMany = deleteMany();
    const oauthAccessTokenDeleteMany = deleteMany();
    const deps = {
      prisma: {
        user: { updateMany: vi.fn(async () => ({ count: 1 })) },
        session: { deleteMany: sessionDeleteMany },
        pageApp: { deleteMany: pageAppDeleteMany },
        oauthConsent: { deleteMany: oauthConsentDeleteMany },
        oauthRefreshToken: { deleteMany: oauthRefreshTokenDeleteMany },
        oauthAccessToken: { deleteMany: oauthAccessTokenDeleteMany },
      },
    } as unknown as AccountStatusDeps;

    await expect(setAccountActive(deps, "user-1", true, false)).resolves.toBe("changed");
    expect(sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
    expect(pageAppDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
    expect(oauthConsentDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
    expect(oauthRefreshTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
    expect(oauthAccessTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: "user-1" } });
  });

  it("disconnects the other computers when one fails", async () => {
    const disconnect = vi.fn(async () => undefined);
    const store = {
      prisma: {
        userDevice: {
          findMany: vi.fn(async () => [
            { id: "device-1", sessionId: null },
            { id: "device-2", sessionId: null },
          ]),
          updateMany: vi.fn(async ({ where }: { where: { id: string } }) => {
            if (where.id === "device-1") throw new Error("unavailable");
            return { count: 1 };
          }),
        },
      },
      devices: { disconnect },
    } as unknown as Parameters<typeof revokeUserDevices>[0];

    await expect(revokeUserDevices(store, "user-1")).rejects.toThrow(AggregateError);
    expect(disconnect).toHaveBeenCalledExactlyOnceWith("device-2", "session-ended");
  });
});
