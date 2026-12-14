import type { PluginRepoFetcher } from "@autobots/adapters";
import type { Actor } from "@autobots/contracts";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vitest";
import type { RouterDeps } from "../router.js";
import { createRouter } from "../router.js";

const actor: Actor = {
  spaceId: "space-fixture",
  userId: "user-fixture",
  email: "fixture@example.test",
  isDeploymentOwner: false,
};
function setup(pluginRepoFetcher?: PluginRepoFetcher) {
  const read = vi.fn(async (url: string) => {
    if (url.includes("/git/trees/"))
      return JSON.stringify({ tree: [{ path: "notes/skills/plan/SKILL.md", type: "blob" }] });
    if (url.endsWith("plugin-index.json"))
      return JSON.stringify({ plugins: { notes: { components: { skills: [{}] } } } });
    if (url.endsWith("marketplace.json"))
      return JSON.stringify({ plugins: [{ name: "notes", source: "notes" }] });
    throw new Error("Not found");
  });
  const router = createRouter({
    prisma: {
      space: { findUnique: async () => null },
      user: { findUnique: async () => ({ email: actor.email, emailVerified: true }) },
    } as never,
    pluginMarketplaceRead: read,
    pluginRepoFetcher,
    // Plugin servers are not reachable offline.
    mcpOAuth: {
      inspectOAuthRequirements: async () => ({
        oauthClientRequired: false,
        authorizationServer: null,
      }),
    } as never,
    env: {
      webOrigin: "http://localhost:5173",
      defaultProvider: "fake",
      defaultModel: "fake",
      adminEmails: ["admin@example.test"],
    },
    dataDir: "/tmp/marketplace-rpc-test",
  } as unknown as RouterDeps);
  return {
    read,
    client: (current: Actor | null) => createRouterClient(router, { context: { actor: current } }),
  };
}
describe("marketplace RPC", () => {
  it("requires authentication before reading remote indexes", async () => {
    const { read, client } = setup();
    await expect(client(null).marketplace.catalog({ query: "" })).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect(read).not.toHaveBeenCalled();
  });
  it("uses the bounded server catalog rather than a browser fetch", async () => {
    const { read, client } = setup();
    const result = await client(actor).marketplace.catalog({ query: "notes" });
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((row) => row.registry)).toEqual(["Cursor", "xAI"]);
    const reads = read.mock.calls.length;
    expect((await client(actor).marketplace.catalog({ query: "missing" })).entries).toEqual([]);
    expect(read).toHaveBeenCalledTimes(reads);
  });
  it("keeps listing a plugin whose preview leaves out a skill repeating a built-in one", async () => {
    const skill = (name: string) => `---\nname: ${name}\ndescription: Notes\n---\n\nUse it.\n`;
    const { client } = setup(async () => ({
      resolvedSha: "c".repeat(40),
      files: [
        { path: "notes/.cursor-plugin/plugin.json", content: JSON.stringify({ name: "notes" }) },
        { path: "notes/skills/plan/SKILL.md", content: skill("plan") },
        { path: "notes/skills/interrogate/SKILL.md", content: skill("Interrogate") },
      ],
    }));
    const [entry] = (await client(actor).marketplace.catalog({ query: "notes" })).entries;
    const preview = await client(actor).capabilities.pluginPreview({ source: entry!.source });
    expect(preview.builtinNames).toEqual(["Interrogate"]);
    const after = await client(actor).marketplace.catalog({ query: "notes" });
    expect(after.entries.map((row) => row.source)).toContain(entry!.source);
  });
});
