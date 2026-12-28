import { serializeModelSecret } from "@rakazo/adapters";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setupModelSettings as setup } from "./model-settings.test-support.js";

function clearApprovalEnvironment() {
  for (const key of [
    "RAKAZO_AUTO_REVIEW_PROVIDER",
    "RAKAZO_AUTO_REVIEW_MODEL",
    "RAKAZO_LOCAL_MODELS",
    "PI_DEFAULT_PROVIDER",
    "PI_DEFAULT_MODEL",
    "PI_DEFAULT_CREDENTIALS",
    "OPENROUTER_API_KEY",
  ])
    vi.stubEnv(key, undefined);
}

function withAutoReviewPreferences(
  prisma: ReturnType<typeof setup>["prisma"],
  preference: { enabled: boolean; skipApprovals: boolean } | null = null,
) {
  Object.assign(prisma, {
    userActionAutoReviewPreference: { findUnique: vi.fn(async () => preference) },
    actionAutoReviewPreference: { findUnique: vi.fn(async () => preference) },
  });
}

describe("auto review availability with connected decision hosts", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("advertises OpenCode Zen as the approval default and enables Auto review without a main model", async () => {
    clearApprovalEnvironment();
    const { call, prisma } = setup({ credentialProvider: "opencode" });
    withAutoReviewPreferences(prisma);

    const role = await call("models/role", { role: "approval" });
    expect(role.response.status).toBe(200);
    expect((await role.response.json()).json.deploymentPrimary).toEqual({
      provider: "opencode",
      modelId: "jev-1.16",
      credentialId: "credential-one",
    });

    const autoReview = await call("autoReview/get", {});
    expect(autoReview.response.status).toBe(200);
    expect((await autoReview.response.json()).json.checkerAvailable).toBe(true);
  });

  it("reports Auto review unavailable when no reviewable provider is connected", async () => {
    clearApprovalEnvironment();
    const { call, prisma } = setup({ credentialProvider: "google" });
    withAutoReviewPreferences(prisma);

    const role = await call("models/role", { role: "approval" });
    expect(role.response.status).toBe(200);
    expect((await role.response.json()).json.deploymentPrimary).toBeNull();

    const autoReview = await call("autoReview/get", {});
    expect(autoReview.response.status).toBe(200);
    expect((await autoReview.response.json()).json.checkerAvailable).toBe(false);
  });

  it.each(["retired", "missing", "unreadable"])(
    "omits an OpenCode Zen approval fallback and disables Auto with %s authentication",
    async (state) => {
      clearApprovalEnvironment();
      const { call, prisma, deps } = setup({ credentialProvider: "opencode" });
      withAutoReviewPreferences(prisma);
      if (state === "retired") {
        vi.mocked(deps.secrets.load).mockResolvedValue(
          serializeModelSecret({ kind: "oauth", reconnectRequired: true }),
        );
      } else if (state === "missing") {
        vi.mocked(prisma.secret.findFirst).mockResolvedValue(null);
      } else {
        vi.mocked(deps.secrets.load).mockRejectedValue(new Error("Unreadable fixture"));
      }

      const role = await call("models/role", { role: "approval" });
      expect(role.response.status).toBe(200);
      expect((await role.response.json()).json.deploymentPrimary).toBeNull();

      const autoReview = await call("autoReview/get", {});
      expect(autoReview.response.status).toBe(200);
      expect((await autoReview.response.json()).json.checkerAvailable).toBe(false);
    },
  );

  it("skips a broken decision host connection and uses a working OpenCode Zen connection", async () => {
    clearApprovalEnvironment();
    const { call, prisma, deps } = setup({ credentialProvider: "opencode" });
    withAutoReviewPreferences(prisma);
    const brokenGo = {
      id: "credential-go",
      userId: "user-one",
      provider: "opencode-go",
      label: "broken-go",
      secretId: "secret-go",
      createdAt: new Date(0),
      updatedAt: new Date(0),
      userPreferences: [],
    };
    const workingZen = {
      id: "credential-zen",
      userId: "user-one",
      provider: "opencode",
      label: "working-zen",
      secretId: "secret-zen",
      createdAt: new Date(0),
      updatedAt: new Date(0),
      userPreferences: [],
    };
    const all = [brokenGo, workingZen];
    vi.mocked(prisma.userModelCredential.findMany).mockImplementation((async ({
      where,
    }: {
      where: { provider?: string | { in: string[] } };
    }) =>
      all.filter(
        (row) =>
          !where.provider ||
          (typeof where.provider === "string"
            ? where.provider === row.provider
            : where.provider.in.includes(row.provider)),
      )) as never);
    vi.mocked(prisma.userModelCredential.findFirst).mockImplementation(
      (async ({ where }: { where: { id?: string; provider?: string } }) =>
        all.find(
          (row) =>
            (!where.id || row.id === where.id) &&
            (!where.provider || row.provider === where.provider),
        ) ?? null) as never,
    );
    vi.mocked(prisma.secret.findFirst).mockImplementation((async ({
      where,
    }: {
      where: { id: string };
    }) =>
      where.id === "secret-go"
        ? null
        : { id: where.id, ciphertext: "fixture-ciphertext" }) as never);
    vi.mocked(deps.secrets.load).mockResolvedValue("fake-api-key-for-offline-tests");

    const role = await call("models/role", { role: "approval" });
    expect(role.response.status).toBe(200);
    expect((await role.response.json()).json.deploymentPrimary).toEqual({
      provider: "opencode",
      modelId: "jev-1.16",
      credentialId: "credential-zen",
    });

    const autoReview = await call("autoReview/get", {});
    expect(autoReview.response.status).toBe(200);
    expect((await autoReview.response.json()).json.checkerAvailable).toBe(true);
  });
});
