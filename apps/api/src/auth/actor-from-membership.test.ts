import type { Auth } from "@rakazo/auth";
import { isRetryableError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { requireMembership } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { streamStillAuthorized } from "../http/rpc-route.js";
import { actorFromMembership, requestSessions } from "./request-session.js";

const actor = {
  userId: "user-1",
  spaceId: "space-support",
  email: "owner@example.test",
  isDeploymentOwner: false,
};
const user = { id: actor.userId, email: actor.email };

it.each([true, false])(
  "reconnects only the same member when pause changes to %s",
  (spacePaused) => {
    const previous = { actor, spacePaused: !spacePaused };
    expect(streamStillAuthorized(previous, previous, actor.spaceId)).toBe(true);
    expect(streamStillAuthorized(previous, null, "")).toBe(false);
    expect(
      streamStillAuthorized(
        previous,
        { actor: { ...actor, spaceId: "other" }, spacePaused },
        actor.spaceId,
      ),
    ).toBe(false);
    expect(
      streamStillAuthorized(
        previous,
        { actor: { ...actor, userId: "other" }, spacePaused },
        actor.spaceId,
      ),
    ).toBe(false);
    expect(() => streamStillAuthorized(previous, { actor, spacePaused }, "")).toThrow(
      expect.toSatisfy(isRetryableError),
    );
  },
);

it("reconnects when the server selects a different unpaused landing Space", () => {
  const previous = { actor, spacePaused: false };
  const current = { actor: { ...actor, spaceId: "other" }, spacePaused: false };
  expect(() => streamStillAuthorized(previous, current, "")).toThrow(
    expect.toSatisfy(isRetryableError),
  );
  expect(streamStillAuthorized(previous, current, actor.spaceId)).toBe(false);
});

function prisma(options: { membership: boolean; failure?: Error }) {
  return {
    spaceMember: {
      findFirst: vi.fn(async () => {
        if (options.failure) throw options.failure;
        return options.membership ? { spaceId: actor.spaceId } : null;
      }),
    },
    deploymentSettings: {
      findUnique: vi.fn(async () => {
        throw new Error("Authorization must not read deployment owner settings");
      }),
    },
  } as unknown as PrismaClient;
}

describe("actorFromMembership", () => {
  it("returns no actor when the user is not a member of the requested Space", async () => {
    await expect(
      actorFromMembership(requireMembership(prisma({ membership: false }), user, "space-other")),
    ).resolves.toBeNull();
  });

  it("returns the actor for a real membership without reading deployment owner settings", async () => {
    const db = prisma({ membership: true });
    await expect(
      actorFromMembership(requireMembership(db, user, "space-support")),
    ).resolves.toEqual(actor);
    expect(db.deploymentSettings.findUnique).not.toHaveBeenCalled();
  });

  it("lets a membership query failure surface instead of looking signed out", async () => {
    const failure = new Error("database unavailable");
    await expect(
      actorFromMembership(
        requireMembership(
          prisma({
            membership: true,
            failure,
          }),
          user,
          "space-support",
        ),
      ),
    ).rejects.toBe(failure);
  });
});

describe("sessionActor", () => {
  it("refuses a member of a paused Space with the paused error", async () => {
    const db = {
      spaceMember: { findFirst: vi.fn(async () => ({ spaceId: actor.spaceId })) },
      space: { findUnique: vi.fn(async () => ({ pausedAt: new Date() })) },
    } as unknown as PrismaClient;
    const auth = {
      api: {
        getSession: vi.fn(async () => ({
          headers: new Headers(),
          response: { user, session: { id: "session-1" } },
        })),
      },
    } as unknown as Auth;
    const { sessionActor } = requestSessions({ auth, prisma: db });
    await expect(
      sessionActor(new Request("http://127.0.0.1/"), actor.spaceId),
    ).rejects.toMatchObject({ kind: "FORBIDDEN", code: "SPACE_PAUSED" });
  });
});
