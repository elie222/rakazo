import { createRouterClient } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import {
  accountPreferencesChangesScope,
  deploymentModelChangesScope,
  integrationInventoryScope,
  pageChangesScope,
  vaultChangesScope,
} from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";
import { spaceChangesFor } from "./space-change-procedures.js";

const actor: Actor = {
  spaceId: "space-1",
  userId: "user-1",
  email: "user@rakazo.test",
  isDeploymentOwner: true,
};

const unpausedSpace = { findUnique: async () => null };

const followChatAlerts = async function* (_userId: string, _spaceId: string, signal: AbortSignal) {
  await new Promise((resolve) => signal.addEventListener("abort", resolve));
};

describe("notifications.subscribe space change signals", () => {
  it("sends each change to the actor's Space as its own frame", async () => {
    const controller = new AbortController();
    const followSpaceChanges = vi.fn(async function* () {
      yield "computerUpdates" as const;
      yield "runs" as const;
      yield "routines" as const;
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts, followSpaceChanges },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe({}))[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toEqual({ type: "computerUpdates" });
      expect((await iterator.next()).value).toEqual({ type: "runs" });
      expect((await iterator.next()).value).toEqual({ type: "routines" });
      expect(followSpaceChanges).toHaveBeenCalledWith(actor.spaceId, expect.any(AbortSignal));
    } finally {
      controller.abort();
    }
  });

  it.each([
    { desktopDevice: true, isDeploymentOwner: true, expected: "computerUpdates" },
    { desktopDevice: true, isDeploymentOwner: true, disabled: true, expected: "deploymentModel" },
    { desktopDevice: false, isDeploymentOwner: true, expected: "deploymentModel" },
    { desktopDevice: true, isDeploymentOwner: false, expected: "deploymentModel" },
  ])(
    "limits cross-Space computer signals to the local desktop owner ($desktopDevice, $isDeploymentOwner, $disabled)",
    async ({ desktopDevice, isDeploymentOwner, disabled, expected }) => {
      const controller = new AbortController();
      async function* followSpaceChanges(scope: string) {
        if (scope !== deploymentModelChangesScope) return;
        yield "computerUpdates" as const;
        yield "deploymentModel" as const;
      }
      const client = createRouterClient(
        createRouter({
          prisma: { space: unpausedSpace },
          env: { desktopHostChoiceEnabled: !disabled },
          events: { followChatAlerts, followSpaceChanges },
        } as unknown as RouterDeps),
        {
          context: {
            actor: { ...actor, isDeploymentOwner },
            desktopDevice,
            signal: controller.signal,
          },
        },
      );
      try {
        const iterator = (await client.notifications.subscribe({}))[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({ type: expected });
      } finally {
        controller.abort();
      }
    },
  );

  it.each([
    { source: actor.spaceId, enabled: true, expected: "localResources" },
    { source: deploymentModelChangesScope, enabled: true, expected: "localResources" },
    { source: deploymentModelChangesScope, enabled: false, expected: "deploymentModel" },
  ])(
    "routes local resource changes from $source to a web client when host choice is $enabled",
    async ({ source, enabled, expected }) => {
      const controller = new AbortController();
      async function* followSpaceChanges(scope: string) {
        if (scope !== source) return;
        yield "localResources" as const;
        yield source === actor.spaceId ? ("runs" as const) : ("deploymentModel" as const);
      }
      const client = createRouterClient(
        createRouter({
          prisma: { space: unpausedSpace },
          env: { desktopHostChoiceEnabled: enabled },
          events: { followChatAlerts, followSpaceChanges },
        } as unknown as RouterDeps),
        {
          context: {
            actor: { ...actor, isDeploymentOwner: false },
            desktopDevice: false,
            signal: controller.signal,
          },
        },
      );
      try {
        const iterator = (await client.notifications.subscribe({}))[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({ type: expected });
      } finally {
        controller.abort();
      }
    },
  );

  it("follows account roster, inventory and organization signals from a paused Space", async () => {
    const controller = new AbortController();
    const chat = vi.fn(followChatAlerts);
    const followSpaceChanges = vi.fn(async function* () {
      yield "pages" as const;
      yield "integrationInventory" as const;
    });
    const followOrganizationChanges = vi.fn(async function* () {
      yield;
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: { findUnique: async () => ({ pausedAt: new Date() }) } },
        events: {
          followChatAlerts: chat,
          followSpaceChanges,
          followOrganizationChanges,
          followRosterChanges: async function* () {
            yield;
          },
        },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const stream = (await client.notifications.subscribe())[Symbol.asyncIterator]();
      expect([
        (await stream.next()).value,
        (await stream.next()).value,
        (await stream.next()).value,
      ]).toEqual(
        expect.arrayContaining([
          { type: "integrationInventory" },
          { type: "organizations" },
          { type: "roster" },
        ]),
      );
      expect(chat).not.toHaveBeenCalled();
      expect(followSpaceChanges).toHaveBeenCalledExactlyOnceWith(
        integrationInventoryScope(actor.userId),
        expect.any(AbortSignal),
      );
    } finally {
      controller.abort();
    }
  });

  it.each([
    ["pages", pageChangesScope],
    ["preferences", accountPreferencesChangesScope],
    ["vault", vaultChangesScope],
    ["integrationInventory", integrationInventoryScope],
  ] as const)(
    "delivers opening %s signals only on the signed-in account's topic",
    async (kind, scopeForUser) => {
      // Vault signals come only from credential providers, so only people with one follow them.
      if (kind === "vault")
        vi.stubEnv("RAKAZO_CREDENTIAL_PROVIDER_ORIGINS", "https://gateway.example.test");
      const controller = new AbortController();
      const followSpaceChanges = vi.fn(async function* (scope: string) {
        if (scope === actor.spaceId || scope === scopeForUser(actor.userId)) {
          yield kind;
        }
      });
      const client = createRouterClient(
        createRouter({
          prisma: { space: unpausedSpace },
          events: { followChatAlerts, followSpaceChanges },
        } as unknown as RouterDeps),
        { context: { actor, signal: controller.signal } },
      );
      try {
        const iterator = (await client.notifications.subscribe())[Symbol.asyncIterator]();
        expect((await iterator.next()).value).toEqual({ type: kind });
        expect(followSpaceChanges).toHaveBeenCalledWith(
          scopeForUser(actor.userId),
          expect.any(AbortSignal),
        );
      } finally {
        controller.abort();
        vi.unstubAllEnvs();
      }
    },
  );

  it("ends the stream half a minute after space change signals fail", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const followSpaceChanges = vi.fn(async function* () {
      yield "runs" as const;
      throw new Error("subscribe failed");
    });
    const client = createRouterClient(
      createRouter({
        prisma: { space: unpausedSpace },
        events: { followChatAlerts, followSpaceChanges },
      } as unknown as RouterDeps),
      { context: { actor, signal: controller.signal } },
    );
    try {
      const iterator = (await client.notifications.subscribe())[Symbol.asyncIterator]();
      expect((await iterator.next()).value).toEqual({ type: "runs" });
      const started = Date.now();
      let endedAt: number | undefined;
      // Heartbeats and alerts keep flowing until the stream ends.
      const drained = (async () => {
        try {
          while (!(await iterator.next()).done);
        } catch (error) {
          endedAt = Date.now();
          throw error;
        }
      })();
      drained.catch(() => {});
      await vi.advanceTimersByTimeAsync(29_000);
      expect(endedAt).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(drained).rejects.toThrow("subscribe failed");
      expect(endedAt! - started).toBe(30_000);
    } finally {
      controller.abort();
      vi.useRealTimers();
    }
  });
});

describe("computer.dismissUpdate", () => {
  it("signals the Space only when a failed update was dismissed", async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const publishSpaceChange = vi.fn(async () => {});
    const client = createRouterClient(
      createRouter({
        prisma: {
          computerUpdate: { updateMany },
          space: unpausedSpace,
          spaceMember: { findUnique: vi.fn(async () => ({ role: "member" })) },
        },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );
    await client.computer.dismissUpdate({ id: "update-1" });
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(actor.spaceId, "computerUpdates");
    updateMany.mockResolvedValueOnce({ count: 0 });
    await client.computer.dismissUpdate({ id: "update-1" });
    expect(publishSpaceChange).toHaveBeenCalledOnce();
  });
});

describe("space change procedures", () => {
  it("signals routines after a routine is removed", async () => {
    const publishSpaceChange = vi.fn(async () => {});
    const client = createRouterClient(
      createRouter({
        prisma: {
          space: unpausedSpace,
          routine: {
            findFirst: vi.fn(async () => ({ id: "routine-1", userId: actor.userId })),
            delete: vi.fn(async () => ({})),
          },
        },
        jobs: { cancel: vi.fn(async () => {}) },
        events: { publishSpaceChange },
      } as unknown as RouterDeps),
      { context: { actor } },
    );
    await client.routines.remove({ routineId: "routine-1" });
    expect(publishSpaceChange).toHaveBeenCalledExactlyOnceWith(actor.spaceId, "routines");
  });

  it("maps a created artifact to the artifacts signal", () => {
    expect(spaceChangesFor(["artifacts", "create"])).toEqual(["artifacts"]);
  });
});
