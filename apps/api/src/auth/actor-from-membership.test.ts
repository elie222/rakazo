import type { Auth } from "@rakazo/auth";
import type { PrismaClient } from "@rakazo/db";
import { requireMembership } from "@rakazo/db";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
import { actorFromMembership, requestSessions } from "./request-session.js";

const actor = {
  userId: "user-1",
  spaceId: "space-support",
  email: "owner@example.test",
  isDeploymentOwner: false,
};
const user = { id: actor.userId, email: actor.email };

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
    const refusal = await sessionActor(new Request("http://127.0.0.1/"), actor.spaceId).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(HTTPException);
    const response = (refusal as HTTPException).getResponse();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "This space is paused", code: "SPACE_PAUSED" });
  });
});
