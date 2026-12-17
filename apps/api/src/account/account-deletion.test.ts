import type * as Adapters from "@rakazo/adapters";
import { destroyBot } from "@rakazo/adapters";
import { deferred } from "@rakazo/core/test-async";
import type * as Db from "@rakazo/db";
import {
  claimOrganizationForDeletion,
  claimSpacesLeavingWithAccount,
  deleteClaimedSpace,
  recordAuditEvent,
  releaseOrganizationDeletionClaim,
  setOrganizationDeletionLease,
} from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteAccountContent, deleteOrganization } from "./account-deletion.js";

vi.mock("@rakazo/adapters", async (importOriginal) => ({
  ...(await importOriginal<typeof Adapters>()),
  destroyBot: vi.fn(),
}));

vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  assertOrganizationOwner: vi.fn(async () => undefined),
  claimOrganizationForDeletion: vi.fn(),
  keepOrganizationTrialUse: vi.fn(async () => undefined),
  setOrganizationDeletionLease: vi.fn(),
  deleteClaimedSpace: vi.fn(),
  deleteEmptyOrganization: vi.fn(async () => undefined),
  releaseOrganizationDeletionClaim: vi.fn(async () => undefined),
  recordAuditEvent: vi.fn(async () => undefined),
  assertNoOwnedOrganizationWithMembers: vi.fn(async () => undefined),
  claimSpacesLeavingWithAccount: vi.fn(),
  deletePageShareSecrets: vi.fn(async () => []),
  leaveInvitedSpaces: vi.fn(async () => []),
  expireSpaceDeletionClaims: vi.fn(async () => undefined),
  restoreSpaceDeletionClaims: vi.fn(async () => undefined),
}));

describe("deleteOrganization lease", () => {
  let spacesLeft: number;
  const prisma = {
    organization: { findUnique: vi.fn(async () => ({ name: "Work" })) },
    connection: { findMany: vi.fn(async () => []) },
    artifact: { findMany: vi.fn(async () => []) },
    bot: { findMany: vi.fn(async () => []) },
    computer: { findMany: vi.fn(async () => []) },
    meetingCalendarConnection: {
      findFirst: vi.fn<() => Promise<{ id: string } | null>>(async () => null),
    },
    space: { count: vi.fn(async () => spacesLeft) },
    // The lease table: every take, renewal, release and fence check finds the row.
    $queryRaw: vi.fn(async () => [{ fence: 1 }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  };
  const deps = (overrides: Record<string, unknown> = {}) =>
    ({
      prisma,
      artifacts: { remove: vi.fn(async () => undefined) },
      ...overrides,
    }) as unknown as Parameters<typeof deleteOrganization>[0];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    spacesLeft = 1;
    vi.mocked(claimOrganizationForDeletion).mockResolvedValue({
      claimId: "organization-deletion:org-1:attempt",
      spaceIds: ["space-1"],
      fresh: true,
    });
    vi.mocked(setOrganizationDeletionLease).mockImplementation(async () => spacesLeft > 0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves billing and files when the calendar provider cannot disconnect", async () => {
    const outage = new Error("calendar provider unavailable");
    const disconnectSpace = vi.fn().mockRejectedValue(outage);
    const cancelOrganizationSubscriptions = vi.fn();
    const remove = vi.fn();
    prisma.meetingCalendarConnection.findFirst.mockResolvedValueOnce({ id: "calendar-1" });

    await expect(
      deleteOrganization(
        deps({
          meetingCalendar: { disconnectSpace },
          billing: { cancelOrganizationSubscriptions },
          artifacts: { remove },
        }),
        "user-1",
        "org-1",
      ),
    ).rejects.toMatchObject({ kind: "SERVICE_UNAVAILABLE", cause: outage });
    expect(disconnectSpace).toHaveBeenCalledWith("space-1");
    expect(cancelOrganizationSubscriptions).not.toHaveBeenCalled();
    expect(prisma.artifact.findMany).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(releaseOrganizationDeletionClaim).toHaveBeenCalledWith(prisma, {
      organizationId: "org-1",
      claimId: "organization-deletion:org-1:attempt",
    });
  });

  it("finishes and records a deletion whose last file cleanup outlasts the lease", async () => {
    const cleanup = deferred();
    vi.mocked(deleteClaimedSpace).mockImplementation(async () => {
      spacesLeft = 0;
      return { artifactKeys: ["blob-1"], pageShareSecrets: [], devSandboxTemplates: [] };
    });
    const remove = vi.fn(() => cleanup.promise);

    const deleting = deleteOrganization(deps({ artifacts: { remove } }), "user-1", "org-1");
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    cleanup.resolve();

    await expect(deleting).resolves.toBeUndefined();
    expect(recordAuditEvent).toHaveBeenCalledOnce();
  });

  it("passes memory resolution into bot teardown before deleting the Space configuration", async () => {
    let configured = true;
    const resolve = vi.fn(async () => {
      expect(configured).toBe(true);
      return null;
    });
    const memoryProviders = { resolve };
    vi.mocked(prisma.bot.findMany).mockResolvedValueOnce([
      { id: "bot-1", spaceId: "space-1", userId: "user-1", name: "Bot", archivedAt: null },
    ] as never);
    vi.mocked(destroyBot).mockImplementationOnce(async (teardown, bot, _context, options) => {
      expect(teardown.memoryProviders).toBe(memoryProviders);
      expect(options.deleteMemories).toBe(true);
      await teardown.memoryProviders!.resolve(bot.spaceId);
      return { removedGroupIds: [] };
    });
    vi.mocked(deleteClaimedSpace).mockImplementation(async () => {
      expect(resolve).toHaveBeenCalledWith("space-1");
      configured = false;
      spacesLeft = 0;
      return { artifactKeys: [], pageShareSecrets: [], devSandboxTemplates: [] };
    });

    await deleteOrganization(deps({ memoryProviders }), "user-1", "org-1");
    expect(destroyBot).toHaveBeenCalledOnce();
    expect(configured).toBe(false);
  });

  it("stops before teardown once renewals fail for most of the lease", async () => {
    const billing = deferred();
    let billingCalled = false;
    vi.mocked(setOrganizationDeletionLease).mockRejectedValue(new Error("database unavailable"));

    const deleting = deleteOrganization(
      deps({
        billing: {
          cancelOrganizationSubscriptions: () => {
            billingCalled = true;
            return billing.promise;
          },
        },
      }),
      "user-1",
      "org-1",
    );
    deleting.catch(() => undefined);
    await vi.waitFor(() => expect(billingCalled).toBe(true));
    await vi.advanceTimersByTimeAsync(4 * 60_000);

    await expect(deleting).rejects.toThrow("Lost the lease");
    billing.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(prisma.artifact.findMany).not.toHaveBeenCalled();
    expect(prisma.bot.findMany).not.toHaveBeenCalled();
    expect(recordAuditEvent).not.toHaveBeenCalled();
  });
});

describe("deleteAccountContent private rows", () => {
  /** Every model finds nothing, and records what it is told to delete. */
  const model = () => ({
    findMany: vi.fn(async () => []),
    deleteMany: vi.fn(async () => undefined),
  });
  const prisma = {
    // The lease table: taking, renewing, releasing and checking the lease all find the row.
    $queryRaw: vi.fn(async () => [{ fence: 1 }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
    bot: model(),
    botDeletion: model(),
    user: { updateMany: async () => ({ count: 1 }) },
    computer: model(),
    meetingCalendarConnection: { findFirst: vi.fn(async () => null) },
    page: model(),
    pageImage: model(),
    artifact: model(),
    artifactShare: model(),
    secret: model(),
    routine: model(),
    scratchpadItem: model(),
    memberMemoryDocument: model(),
    memorySuggestion: model(),
    thread: model(),
    collection: model(),
    taughtSkill: model(),
  };
  const deps = {
    prisma,
    sandbox: {},
    artifacts: { remove: vi.fn(async () => undefined) },
  } as unknown as Parameters<typeof deleteAccountContent>[0];

  beforeEach(() => {
    vi.clearAllMocks();
    // A case above leaves its own behaviour on this mock.
    vi.mocked(deleteClaimedSpace).mockReset();
    vi.mocked(claimSpacesLeavingWithAccount).mockResolvedValue({
      claimId: "account-deletion:user-1",
      attemptId: "attempt-1",
      spaceIds: ["space-1"],
      takenOver: [],
    });
  });

  it("deletes the account's private collections and lessons in the Spaces that stay, and only those", async () => {
    await deleteAccountContent(deps, "user-1");

    const privateRows = { memberUserId: "user-1", spaceId: { notIn: ["space-1"] } };
    expect(prisma.collection.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: privateRows });
    expect(prisma.taughtSkill.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: privateRows });
  });

  it("removes download links this account made for files that stay", async () => {
    await deleteAccountContent(deps, "user-1");
    const shares = { spaceId: { notIn: ["space-1"] }, secret: { is: { userId: "user-1" } } };
    expect(prisma.secret.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { artifactShare: { is: shares } },
      select: { id: true, ciphertext: true },
    });
    expect(prisma.artifactShare.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: shares });
    expect(prisma.secret.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: [] } } });
  });
});
