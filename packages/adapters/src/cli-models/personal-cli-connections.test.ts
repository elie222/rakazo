import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunRequest, AgentRuntime, JobPublisher } from "@rakazo/adapter-kit";
import { ConnectionSetupError } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { currentDbContext, runAsTenant } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildModelConnectPlaintext, modelCredentialDto } from "../models/model-connect.js";
import {
  modelBilling,
  parseModelSecret,
  secretValuesToRedact,
  serializeModelSecret,
} from "../models/model-secret.js";
import {
  findConnectedModelCredential,
  validateModelAuthAvailability,
} from "../models/model-selection.js";
import { ANTIGRAVITY_CLI_PROVIDER_ID } from "../providers/agent-cli/antigravity/provider-id.js";
import { KIMI_CODE_CLI_PROVIDER_ID } from "../providers/agent-cli/kimi-code/provider-id.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "../providers/agent-cli/mistral-vibe/provider-id.js";
import { OPENCODE_CLI_PROVIDER_ID } from "../providers/agent-cli/opencode/provider-id.js";
import { CLAUDE_CODE_PROVIDER_ID } from "../providers/cli-model/claude-code/provider-id.js";
import type { AcpAgentDescriptor } from "../runtime/acp/acp-agent.js";
import * as acp from "../runtime/acp/acp-connection.js";
import * as probes from "../runtime/acp/acp-probe.js";
import { AcpSignInRequiredError } from "../runtime/acp/acp-probe.js";
import { ownerCliHome } from "./owner-cli-profile.js";
import { PERSONAL_CLI_BILLING_REFUSAL, PERSONAL_CLI_SHARED_REFUSAL } from "./personal-access.js";
import {
  connectablePersonalCli,
  finishOwnerCliCleanup,
  ownerCliCleanupJob,
  personalCliCatalogEntries,
  probeOwnerCliModels,
  probePersonalCliModels,
  signInOwnerCli,
} from "./personal-cli-connections.js";
import { cliModelRuntime } from "./runtime.js";

async function mountProfileVolume(root: string) {
  const id = "00000000-0000-4000-8000-000000000001";
  vi.stubEnv("RAKAZO_CLI_VOLUME_ID", id);
  await mkdir(join(root, ".rakazo-cli-volume", id), { recursive: true, mode: 0o700 });
}

function fakePrisma(userCount: number, modelCreditsEnabled = false): PrismaClient {
  return {
    user: { count: vi.fn(async () => userCount) },
    deploymentSettings: {
      findUnique: vi.fn(async () => ({ modelCreditsEnabled })),
    },
  } as unknown as PrismaClient;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("personalCliCatalogEntries", () => {
  it("offers Gemini (Antigravity CLI) on an eligible personal local install", async () => {
    const entries = await personalCliCatalogEntries({
      prisma: fakePrisma(1),
      billingEnabled: false,
      hostEligible: () => true,
    });

    expect(entries).toEqual([
      expect.objectContaining({
        provider: OPENCODE_CLI_PROVIDER_ID,
        providerName: "OpenCode (CLI)",
        auth: "cli",
        placeholder: true,
        images: true,
        cliSetup: {
          signInCommand: "opencode auth login",
        },
      }),
      expect.objectContaining({
        provider: ANTIGRAVITY_CLI_PROVIDER_ID,
        providerName: "Gemini (Antigravity CLI)",
        auth: "cli",
        placeholder: true,
        images: true,
        cliSetup: {
          signInCommand: 'agy acp --gemini-dir "$HOME/.rakazo-antigravity" --login',
        },
      }),
      expect.objectContaining({
        provider: KIMI_CODE_CLI_PROVIDER_ID,
        providerName: "Kimi Code (CLI)",
        auth: "cli",
        placeholder: true,
        images: true,
        cliSetup: {
          signInCommand: 'KIMI_CODE_HOME="$HOME/.rakazo-kimi-code" kimi login',
        },
      }),
      expect.objectContaining({
        provider: MISTRAL_VIBE_CLI_PROVIDER_ID,
        providerName: "Mistral Vibe (CLI)",
        auth: "cli",
        placeholder: true,
        images: true,
        cliSetup: {
          signInCommand: 'VIBE_HOME="$HOME/.rakazo-mistral-vibe" vibe-acp --setup',
        },
      }),
      expect.objectContaining({
        provider: CLAUDE_CODE_PROVIDER_ID,
        providerName: "Claude Code (CLI)",
        auth: "cli",
        placeholder: true,
        images: true,
        cliSetup: {
          signInCommand: "claude auth login",
        },
      }),
    ]);
  });

  it.skipIf(process.platform !== "linux")(
    "offers browser sign-in on an opted-in shared host while refusing a host-profile probe",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "profile-catalog-"));
      const deps = { prisma: fakePrisma(2), hostEligible: () => false };
      try {
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", join(root, "missing"));
        await expect(personalCliCatalogEntries(deps)).resolves.toEqual([]);
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
        await chmod(root, 0o755);
        await expect(personalCliCatalogEntries(deps)).resolves.toEqual([]);
        await chmod(root, 0o700);
        await expect(personalCliCatalogEntries(deps)).resolves.toEqual([]);
        await mountProfileVolume(root);
        const entries = await personalCliCatalogEntries(deps);
        expect(entries).toEqual([
          expect.objectContaining({
            provider: ANTIGRAVITY_CLI_PROVIDER_ID,
            signIn: "auth-url",
            auth: "oauth",
          }),
        ]);
        expect(entries[0]?.cliSetup).toBeUndefined();
        await expect(probePersonalCliModels(ANTIGRAVITY_CLI_PROVIDER_ID, deps)).rejects.toThrow(
          PERSONAL_CLI_SHARED_REFUSAL,
        );
        await expect(
          personalCliCatalogEntries({ ...deps, prisma: fakePrisma(2, true) }),
        ).resolves.toEqual([]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("stays unavailable on hosted Rakazo, multi-user servers, Docker containers, or when excluded by allowlist", async () => {
    expect(
      await personalCliCatalogEntries({
        prisma: fakePrisma(1),
        billingEnabled: true,
        hostEligible: () => true,
      }),
    ).toEqual([]);

    expect(
      await personalCliCatalogEntries({
        prisma: fakePrisma(1, true),
        hostEligible: () => true,
      }),
    ).toEqual([]);

    expect(
      await personalCliCatalogEntries({
        prisma: fakePrisma(2),
        billingEnabled: false,
        hostEligible: () => true,
      }),
    ).toEqual([]);

    expect(
      await personalCliCatalogEntries({
        prisma: fakePrisma(1),
        billingEnabled: false,
        hostEligible: () => false,
      }),
    ).toEqual([]);

    vi.stubEnv("RAKAZO_MODEL_PROVIDER_ALLOWLIST", "openrouter,google");
    expect(
      await personalCliCatalogEntries({
        prisma: fakePrisma(1),
        billingEnabled: false,
        hostEligible: () => true,
      }),
    ).toEqual([]);
  });
});

describe("probePersonalCliModels", () => {
  it("verifies eligibility before probing and returns the CLI's models", async () => {
    const probe = vi.fn(async () => ({
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      ],
      defaultModelId: "gemini-3-pro",
    }));

    const result = await probePersonalCliModels(ANTIGRAVITY_CLI_PROVIDER_ID, {
      prisma: fakePrisma(1),
      billingEnabled: false,
      hostEligible: () => true,
      probe,
    });

    expect(result).toEqual({
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro" },
        { id: "gemini-3-flash", label: "Gemini 3 Flash" },
      ],
      defaultModelId: "gemini-3-pro",
    });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("refuses hosted billing, multi-user servers, ineligible hosts, and non-CLI providers", async () => {
    const probe = vi.fn();

    await expect(
      probePersonalCliModels(ANTIGRAVITY_CLI_PROVIDER_ID, {
        prisma: fakePrisma(1),
        billingEnabled: true,
        hostEligible: () => true,
        probe,
      }),
    ).rejects.toThrow(PERSONAL_CLI_BILLING_REFUSAL);

    await expect(
      probePersonalCliModels(ANTIGRAVITY_CLI_PROVIDER_ID, {
        prisma: fakePrisma(2),
        billingEnabled: false,
        hostEligible: () => true,
        probe,
      }),
    ).rejects.toThrow(PERSONAL_CLI_SHARED_REFUSAL);

    await expect(
      probePersonalCliModels(ANTIGRAVITY_CLI_PROVIDER_ID, {
        prisma: fakePrisma(1),
        billingEnabled: false,
        hostEligible: () => false,
        probe,
      }),
    ).rejects.toBeInstanceOf(ConnectionSetupError);

    await expect(
      probePersonalCliModels("google", {
        prisma: fakePrisma(1),
        billingEnabled: false,
        hostEligible: () => true,
        probe,
      }),
    ).rejects.toBeInstanceOf(ConnectionSetupError);

    expect(probe).not.toHaveBeenCalled();
  });
});

describe("CLI stored model connection", () => {
  it("uses a matching personal catalog for shared bots and routines but respects an owned pin", async () => {
    const actor = { userId: "member", spaceId: "space" };
    const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
    const row = (id: string) => ({
      id,
      provider,
      userId: actor.userId,
      label: id,
      secretId: id,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const primary = row("primary");
    const other = row("other");
    const host = row("host");
    let preferred = primary;
    let connections = [primary, other, host];
    const snapshot = (id: string) =>
      serializeModelSecret({ kind: "cli", profileId: id, enabledModelIds: [id] });
    const prisma = {
      userModelCredential: {
        findFirst: async ({ where }: { where: { id: string } }) => {
          const match = [primary, host].find((candidate) => candidate.id === where.id);
          return match ? { ...match, userPreferences: [] } : null;
        },
        findMany: async () => connections,
      },
      userModelPreference: {
        findMany: async () => [
          { credential: preferred, modelId: "other", thinkingLevel: null, updatedAt: new Date(0) },
        ],
      },
      secret: {
        findFirst: async ({ where }: { where: { id: string } }) => ({
          id: where.id,
          ciphertext:
            where.id === host.id
              ? serializeModelSecret({ kind: "cli", enabledModelIds: ["host-only"] })
              : snapshot(where.id),
        }),
      },
    } as unknown as PrismaClient;
    const resolve = (model: string, preferredCredentialId?: string) =>
      findConnectedModelCredential(
        prisma,
        { load: async (value) => value },
        actor,
        provider,
        model,
        { preferredCredentialId },
      );
    expect((await resolve("other", "foreign"))?.id).toBe(other.id);
    expect((await resolve("other"))?.id).toBe(other.id);
    expect((await resolve("other", primary.id))?.id).toBe(primary.id);
    expect(await resolve("removed")).toBeNull();
    // A stale personal catalog must not silently switch the funding account.
    expect(await resolve("host-only")).toBeNull();
    preferred = host;
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
    expect(await resolve("host-only")).toBeNull();
    connections = [host];
    expect((await resolve("host-only"))?.id).toBe(host.id);
    if (process.platform === "linux") {
      vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
      expect(await resolve("host-only")).toBeNull();
      connections = [primary, other, host];
      expect((await resolve("other"))?.id).toBe(other.id);
      expect(await resolve("host-only")).toBeNull();
      expect(await resolve("host-only", "foreign")).toBeNull();
    }
    expect((await resolve("host-only", host.id))?.id).toBe(host.id);
    expect(
      modelCredentialDto({ ...primary, defaultModel: "other" }, snapshot(primary.id))
        .enabledModelIds,
    ).toEqual(["primary"]);
  });

  it("stores no secrets, rejects API keys, and serializes enabled models", () => {
    expect(connectablePersonalCli(ANTIGRAVITY_CLI_PROVIDER_ID)).toBeDefined();
    expect(() =>
      buildModelConnectPlaintext({
        provider: ANTIGRAVITY_CLI_PROVIDER_ID,
        cli: true,
        apiKey: "sk-should-be-rejected",
        modelId: "gemini-3-pro",
      }),
    ).toThrow("not an API key");

    const plaintext = buildModelConnectPlaintext({
      provider: ANTIGRAVITY_CLI_PROVIDER_ID,
      cli: true,
      modelId: "gemini-3-pro",
      enabledModelIds: ["gemini-3-pro", "gemini-3-flash"],
    });
    const parsed = parseModelSecret(plaintext);
    expect(parsed).toEqual({
      kind: "cli",
      enabledModelIds: ["gemini-3-pro", "gemini-3-flash"],
    });
    expect(secretValuesToRedact(parsed)).toEqual([]);
    expect(modelBilling({ secret: parsed })).toBe("subscription");

    const dto = modelCredentialDto(
      {
        id: "cred-1",
        provider: ANTIGRAVITY_CLI_PROVIDER_ID,
        label: "Gemini (Antigravity CLI)",
        defaultModel: "gemini-3-pro",
      },
      plaintext,
    );
    expect(dto).toMatchObject({
      authKind: "cli",
      hasKey: false,
      enabledModelIds: ["gemini-3-pro", "gemini-3-flash"],
    });
  });
});

describe("cliModelRuntime", () => {
  const fallback: AgentRuntime = {
    describe: () => ({ id: "fallback" }) as never,
    abort: vi.fn(async () => {}),
    async *run() {
      yield { type: "text", text: "fallback" };
      yield { type: "done" };
    },
  };

  const sampleRequest = (provider: string): AgentRunRequest => ({
    botId: "bot-1",
    threadId: "thread-1",
    runId: "run-1",
    prompt: "hello",
    instructions: "You are Pip.",
    history: [],
    tools: [],
    usageOperationKind: "answer",
    model: { provider, id: "gemini-3-pro" },
    executeTool: vi.fn(),
  });

  const dispatchCases = [
    "revision",
    "summary",
    "turn",
    "stop",
    "retry",
    "expired",
    "archive",
    "restricted",
    "archived sum",
    "catalog",
    "retained",
    "replaced",
    "routine",
  ];
  it.skipIf(process.platform !== "linux").each(dispatchCases)(
    "checks personal plan authorization at launch and prompt dispatch for %s",
    async (kind) => {
      const root = await mkdtemp(join(tmpdir(), "summary-cli-"));
      const start = vi.spyOn(acp, "startAcpAgent").mockImplementation(() => {
        throw new Error("mock CLI started");
      });
      try {
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
        await mountProfileVolume(root);
        const home = await ownerCliHome(root, ANTIGRAVITY_CLI_PROVIDER_ID, "member", "fixture");
        await home[Symbol.asyncDispose]();
        const prisma = fakePrisma(1);
        let member = false;
        let closed = false;
        let archived = false;
        let visible = true;
        let status = "running";
        let fence = 3;
        let leaseExpiresAt = new Date(Date.now() + 300_000);
        let botLocked = false;
        let refreshed = false;
        let deleted = false;
        const locks = new Set<string>();
        const lookup = async (query: TemplateStringsArray, ...values: unknown[]) => {
          const sql = query.join("");
          if (sql.includes("= ANY(")) {
            expect(sql).toContain("FOR SHARE");
            const [rows, , ids] = values as [{ sql: string }, unknown, string[]];
            const table = /FROM ("\w+") WHERE/.exec(rows.sql)?.[1];
            for (const id of ids) locks.add(`${table}:${id}`);
            return ids.map((id) => ({ id }));
          }
          if (sql.includes("FROM user_model_credentials")) {
            expect(botLocked).toBe(true);
            expect(sql).toContain("JOIN secrets");
            expect(locks).toContain('"user_model_credentials":connection');
            expect(locks).toContain('"secrets":sealed');
            if (kind === "routine") expect(locks).toContain('"routines":routine-1');
            const ciphertext = refreshed ? "new" : "original";
            return [{ ciphertext }];
          }
          if (sql.includes("FROM runs")) {
            expect(locks).toContain('"runs":run-1');
            expect(sql).toContain("status = 'running'");
            expect(sql).toContain('"leaseOwner" =');
            expect(sql).toContain('"leaseFence" =');
            expect(values).toEqual(["run-1", "worker", 3]);
            if (status !== "running" || values[2] !== fence) return [];
            return [{ leaseExpiresAt }];
          }
          if (sql.includes("page_revision_requests")) {
            expect(currentDbContext()?.kind).toBe("system");
            expect(locks).toContain(`"page_revision_requests":${values[0]}`);
            if (closed && sql.includes("status = 'pending'")) return [];
          }
          if (sql.includes("space_members")) {
            expect(sql).toContain("FOR SHARE OF sm");
            expect(locks).toContain('"bots":bot-1');
            expect(locks).toContain('"user":member');
            botLocked = true;
            if (!member || (archived && sql.includes('b."archivedAt" IS NULL'))) return [];
            return [{ role: "member" }];
          }
          return [{ id: "connection" }];
        };
        Object.assign(prisma, {
          routine: { findFirst: async () => (deleted ? null : { id: "routine-1" }) },
          pageRevisionRequest: { findFirst: async () => ({ id: "revision" }) },
          userModelCredential: { findFirst: async () => ({ id: "connection" }) },
          thread: { findFirst: async () => ({ id: "thread-1" }) },
          run: {
            findFirst: async () => ({
              id: "source",
              userId: "member",
              trigger: kind === "routine" ? "routine" : "user",
              routineId: kind === "routine" && !deleted ? "routine-1" : null,
              clientNonce: null,
              botId: "bot-1",
              threadId: "thread-1",
              spaceId: "space",
              status: "completed",
            }),
          },
          $transaction: (work: (tx: unknown) => Promise<unknown>) => {
            botLocked = false;
            locks.clear();
            return work({
              $queryRaw: lookup,
              routine: prisma.routine,
              bot: {
                findFirst: async ({ where }: { where: unknown }) => {
                  expect(botLocked).toBe(true);
                  expect(where).toMatchObject({
                    id: "bot-1",
                    OR: expect.arrayContaining([{ members: { some: { userId: "member" } } }]),
                  });
                  return visible ? { id: "bot-1" } : null;
                },
              },
            });
          },
        });
        const runtime = cliModelRuntime(
          { defaultProvider: "fixture", defaultModel: "default", deploymentModelConfigured: false },
          fallback,
          {
            prisma,
            billingEnabled: false,
            secretStore: {
              load: async (ref: string) => {
                expect(ref).toBe("new");
                return serializeModelSecret({
                  kind: "cli",
                  profileId: kind === "replaced" ? "other" : "fixture",
                  enabledModelIds: kind === "catalog" ? ["other-model"] : ["gemini-3-pro"],
                });
              },
            },
          },
        );
        const request = sampleRequest(ANTIGRAVITY_CLI_PROVIDER_ID);
        request.model.connectionId = "connection";
        request.model.cliProfile = {
          ownerId: "member",
          profileId: "fixture",
          secretId: "sealed",
          catalogVersion: hash("sha256", "original"),
        };
        if (kind === "summary" || kind === "archived sum") {
          request.auxiliaryResource = {
            kind: "compaction",
            spaceId: "space",
            requesterId: "member",
            sourceRunId: "source",
          };
          request.usageOperationKind = "compaction";
        }
        if (kind === "revision")
          request.auxiliaryResource = { kind: "pageRevision", requestId: "revision" };
        if (!request.auxiliaryResource) request.runLease = { owner: "worker", fence };
        const execute = async () => {
          for await (const event of runtime.run(request, {})) return event;
        };
        const run = () =>
          kind === "revision"
            ? runAsTenant({ userId: "member", spaceId: "space" }, execute)
            : execute();
        await expect(run()).rejects.toMatchObject({ kind: "FORBIDDEN" });
        expect(start).not.toHaveBeenCalled();
        member = true;
        await expect(run()).rejects.toThrow("mock CLI started");
        expect(start).toHaveBeenCalledOnce();
        const calls: string[] = [];
        start.mockImplementationOnce(() => ({
          request: async <T>(method: string) => {
            calls.push(method);
            if (method === "session/new") {
              if (kind === "revision") closed = true;
              else if (kind === "archive" || kind === "archived sum") archived = true;
              else if (kind === "restricted") visible = false;
              else if (kind === "stop") status = "cancelled";
              else if (kind === "retry") fence++;
              else if (kind === "expired") leaseExpiresAt = new Date(0);
              else if (["catalog", "retained", "replaced"].includes(kind)) refreshed = true;
              else if (kind === "routine") deleted = true;
              else member = false;
            }
            return {
              protocolVersion: 1,
              sessionId: "session",
              configOptions: [{ id: "model", currentValue: request.model.id }],
              stopReason: "end_turn",
            } as T;
          },
          exited: new Promise<Error>(() => {}),
          lastHeardAt: Date.now,
          stderrTail: () => "",
          notify: vi.fn(),
          stop: vi.fn(),
        }));
        if (kind === "retained") {
          await run();
          expect(calls).toContain("session/prompt");
        } else {
          await expect(run()).rejects.toMatchObject({ kind: "FORBIDDEN" });
          expect(calls).not.toContain("session/prompt");
        }
        expect(calls).toContain("session/new");
      } finally {
        start.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("wraps connectable personal CLIs even when another deployment model is configured, but not when billing is enabled", async () => {
    const personal = cliModelRuntime(
      {
        defaultProvider: "openrouter",
        defaultModel: "anthropic/claude-haiku-5.5",
        deploymentModelConfigured: true,
      },
      fallback,
      { prisma: fakePrisma(2), billingEnabled: false, hostEligible: () => true },
    );
    await expect(async () => {
      for await (const _ of personal.run(sampleRequest(ANTIGRAVITY_CLI_PROVIDER_ID), {})) {
        // Should fail on personalCliAccessCheck because userCount === 2.
      }
    }).rejects.toThrow(PERSONAL_CLI_SHARED_REFUSAL);

    const hosted = cliModelRuntime(
      {
        defaultProvider: "openrouter",
        defaultModel: "anthropic/claude-haiku-5.5",
        deploymentModelConfigured: true,
      },
      fallback,
      { prisma: fakePrisma(1), billingEnabled: true },
    );
    expect(hosted).toBe(fallback);
  });

  it.skipIf(process.platform !== "linux")(
    "distinguishes an unavailable volume from a lost profile without exposing paths or spending a backup",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "missing-cli-"));
      try {
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
        const prisma = fakePrisma(1);
        Object.assign(prisma, {
          userModelCredential: { findFirst: async () => ({ id: "connection" }) },
          run: { findFirst: async () => ({ id: "run-1", userId: "member", trigger: "user" }) },
        });
        const runtime = cliModelRuntime(
          { defaultProvider: "fixture", defaultModel: "default", deploymentModelConfigured: false },
          fallback,
          { prisma, billingEnabled: false },
        );
        const request = sampleRequest(ANTIGRAVITY_CLI_PROVIDER_ID);
        request.model.connectionId = "connection";
        request.model.cliProfile = { ownerId: "member", profileId: "lost", secretId: "sealed" };
        const resolve = vi.fn();
        request.fallbackModels = [{ provider: "fixture", id: "other" }];
        request.resolveFallbackModel = resolve;
        const start = async () => {
          for await (const event of runtime.run(request, {})) return event;
        };
        await mountProfileVolume(root);
        await expect(start()).rejects.toMatchObject({
          kind: "FORBIDDEN",
          message: expect.not.stringContaining(root),
        });
        vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", join(root, "unmounted"));
        await expect(start()).rejects.toMatchObject({
          kind: "SERVICE_UNAVAILABLE",
          message: expect.not.stringContaining(root),
        });
        expect(resolve).not.toHaveBeenCalled();
        expect(await readdir(root)).toEqual([".rakazo-cli-volume"]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects CLI models absent from the stored enabledModelIds snapshot", () => {
    const plaintext = serializeModelSecret({
      kind: "cli",
      enabledModelIds: ["gemini-3-pro"],
    });
    expect(
      validateModelAuthAvailability(ANTIGRAVITY_CLI_PROVIDER_ID, "gemini-3-pro", plaintext),
    ).toBeUndefined();
    expect(
      validateModelAuthAvailability(ANTIGRAVITY_CLI_PROVIDER_ID, "gemini-old", plaintext),
    ).toBe("Choose a model offered by this local CLI connection.");
  });
});

it.skipIf(process.platform !== "linux")(
  "never creates a profile on an empty unmounted path",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "profile-unmounted-"));
    try {
      await expect(
        ownerCliHome(root, ANTIGRAVITY_CLI_PROVIDER_ID, "member", "profile"),
      ).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "advances the retired login backup when inline removal fails after commit",
  async () => {
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", undefined);
    const job = ownerCliCleanupJob(ANTIGRAVITY_CLI_PROVIDER_ID, "fixture", "fixture-login");
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const cancel = vi.fn();
    await finishOwnerCliCleanup({ enqueue, cancel } as unknown as JobPublisher, job);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith({ ...job, availableAt: expect.any(Date) });
    expect(enqueue.mock.calls[0]![0].availableAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(cancel).not.toHaveBeenCalled();
  },
);

it.skipIf(process.platform !== "linux")(
  "advances the same backup job immediately when an abandoned login cannot be removed",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "profile-discard-"));
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
    const descriptor = connectablePersonalCli(provider)!.descriptor;
    const failure = new Error("fixture sign-in stopped");
    const signIn = vi.spyOn(descriptor, "signInOwner").mockImplementation(async () => {
      await chmod(root, 0o755);
      throw failure;
    });
    const enqueue = vi.fn().mockResolvedValue(undefined);
    const jobs = { enqueue, cancel: vi.fn() } as unknown as JobPublisher;
    try {
      await mountProfileVolume(root);
      await expect(
        signInOwnerCli(
          provider,
          "member",
          { prisma: fakePrisma(2), jobs },
          vi.fn(),
          new AbortController().signal,
        ),
      ).rejects.toBe(failure);
      expect(signIn).toHaveBeenCalledOnce();
      expect(enqueue).toHaveBeenCalledTimes(2);
      const [backup, immediate] = enqueue.mock.calls.map(([job]) => job);
      expect(backup.availableAt.getTime()).toBeGreaterThan(Date.now());
      expect(immediate).toMatchObject({ payload: backup.payload, replaceKey: backup.replaceKey });
      expect(immediate.availableAt.getTime()).toBeLessThanOrEqual(Date.now());
      expect(jobs.cancel).not.toHaveBeenCalled();
    } finally {
      signIn.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps a verified profile across a mount change and refuses the stale underlying copy",
  async () => {
    const work = await mkdtemp(join(tmpdir(), "fixture-volume-"));
    const root = join(work, "profiles");
    const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    try {
      await mkdir(root, { mode: 0o700 });
      await mountProfileVolume(root);
      await using _created = await ownerCliHome(root, provider, "member", "profile");
      const probe = vi.fn(async (agent: AcpAgentDescriptor) => {
        await rename(root, join(work, "mounted"));
        await mkdir(root, { mode: 0o700 });
        const { env } = await agent.launch({
          cwd: work,
          files: work,
          instructions: "",
          toolServer: "",
          env: {},
        });
        execFileSync(
          process.execPath,
          ["-e", 'require("node:fs").accessSync(process.env.HOME + "/run")'],
          { env },
        );
        return { models: [{ id: "choice", label: "Choice" }] };
      });
      const deps = { prisma: fakePrisma(2), probe };
      await expect
        .soft(probeOwnerCliModels(provider, "member", "profile", deps))
        .resolves.toHaveProperty("models");
      await rename(join(work, "mounted"), root);
      await rename(join(root, ".rakazo-cli-volume"), join(work, "marker"));
      await expect(probeOwnerCliModels(provider, "member", "profile", deps)).rejects.toMatchObject({
        kind: "SERVICE_UNAVAILABLE",
      });
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "refreshes only an existing owner's profile without starting another login",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "rakazo-profile-refresh-"));
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
    const models = { models: [{ id: "new-choice", label: "New choice" }] };
    const probe = vi.fn(async () => models);
    const deps = { prisma: fakePrisma(2), probe };
    try {
      await expect(probeOwnerCliModels(provider, "member", "profile", deps)).rejects.toMatchObject({
        kind: "SERVICE_UNAVAILABLE",
      });
      expect(probe).not.toHaveBeenCalled();
      await mountProfileVolume(root);
      await using _created = await ownerCliHome(root, provider, "member", "profile");
      await expect(probeOwnerCliModels(provider, "member", "profile", deps)).resolves.toEqual(
        models,
      );
      await expect(
        probeOwnerCliModels(provider, "other-member", "profile", deps),
      ).rejects.toThrow();
      await expect(probeOwnerCliModels(provider, "member", "retired", deps)).rejects.toThrow(
        "Sign in again",
      );
      expect(probe).toHaveBeenCalledTimes(1);
      probe.mockRejectedValueOnce(new AcpSignInRequiredError("private diagnostics"));
      await expect(probeOwnerCliModels(provider, "member", "profile", deps)).rejects.toThrow(
        "Sign in again",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux").each(["authorization", "probe failure", "save"])(
  "refuses a login on a private volume replaced during %s",
  async (phase) => {
    const work = await mkdtemp(join(tmpdir(), "profile-swap-"));
    const root = join(work, "profiles");
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", root);
    const provider = ANTIGRAVITY_CLI_PROVIDER_ID;
    const descriptor = connectablePersonalCli(provider)!.descriptor;
    const mount = () => mountProfileVolume(root);
    const swap = async () => {
      await rename(root, join(work, "previous"));
      await mount();
    };
    const signIn = vi.spyOn(descriptor, "signInOwner").mockImplementation(async () => {
      if (phase !== "save") await swap();
    });
    const probe = vi
      .spyOn(probes, "probeAcpAgent")
      .mockResolvedValue({ models: [{ id: "choice", label: "Choice" }] });
    if (phase === "probe failure") probe.mockRejectedValueOnce(new Error("probe failed"));
    const jobs = { enqueue: vi.fn(), cancel: vi.fn() } as unknown as JobPublisher;
    try {
      await mount();
      const pending = signInOwnerCli(
        provider,
        "member",
        { prisma: fakePrisma(2), jobs },
        vi.fn(),
        new AbortController().signal,
      );
      if (phase === "probe failure") {
        await expect(pending).rejects.toThrow("probe failed");
        expect(await readdir(join(work, "previous"), { recursive: true })).not.toContainEqual(
          expect.stringMatching(/\/run$/),
        );
      } else if (phase === "authorization") {
        await expect(pending).rejects.toBeInstanceOf(ConnectionSetupError);
      } else {
        const login = await pending;
        login.claim();
        await login.verifyProfile();
        await swap();
        await expect(login.verifyProfile()).rejects.toBeInstanceOf(ConnectionSetupError);
      }
      expect(signIn).toHaveBeenCalledOnce();
      expect(await readdir(root)).toEqual([".rakazo-cli-volume"]);
    } finally {
      signIn.mockRestore();
      probe.mockRestore();
      await rm(work, { recursive: true, force: true });
    }
  },
);
