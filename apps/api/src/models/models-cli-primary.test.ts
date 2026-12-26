import { serializeModelSecret } from "@rakazo/adapters";
import { expect, it, vi } from "vitest";
import { setupModelSettings } from "./model-settings.test-support.js";

it.skipIf(process.platform !== "linux")(
  "keeps the main model unchanged if the personal connection or its catalog changes before save",
  async () => {
    const provider = "antigravity-cli";
    const primary = { provider, modelId: "fixture-model", credentialId: "credential-one" };
    const { call, deps, prisma, roles } = setupModelSettings({ credentialProvider: provider });
    Object.assign(prisma, { user: { count: async () => 1 } });
    vi.mocked(deps.secrets.load).mockResolvedValue(
      serializeModelSecret({
        kind: "cli",
        profileId: "fixture",
        enabledModelIds: [primary.modelId],
      }),
    );
    const tx = await prisma.$transaction(async (client) => client);
    let changed: "connection" | "catalog" | undefined = "connection";
    Object.assign(tx, {
      $executeRaw: async () => (changed === "connection" ? 0 : 1),
      $queryRaw: async (sql: TemplateStringsArray) =>
        String(sql).includes("FROM secrets") && changed === "catalog" ? [] : [{ locked: 1 }],
    });
    const save = async () =>
      (await call("models/setRole", { role: "main", scope: "account", primary })).response.status;
    vi.stubEnv("RAKAZO_CLI_PROFILE_ROOT", "/fixture");
    try {
      expect(await save()).toBe(409);
      expect(roles()).toEqual([]);
      changed = "catalog";
      expect(await save()).toBe(409);
      expect(roles()).toEqual([]);
      changed = undefined;
      expect(await save()).toBe(200);
      expect(roles()).toEqual([expect.objectContaining(primary)]);
    } finally {
      vi.unstubAllEnvs();
    }
  },
);
