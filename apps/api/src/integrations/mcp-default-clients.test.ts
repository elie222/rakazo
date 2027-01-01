import { EncryptedSecretStore, parseMcpOAuthDefaultClients } from "@rakazo/adapters";
import type { Actor, McpDefaultOAuthClientInput } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { McpDefaultClientDeps } from "./mcp-default-clients.js";
import { saveMcpDefaultClient } from "./mcp-default-clients.js";

const ISSUER = "https://issuer.example/";
const storedClients = {
  [ISSUER]: {
    client_id: "fake-client",
    client_secret: "fake-client-secret",
    servers: ["https://mcp.example.test"],
  },
};

function harness(initial = storedClients) {
  const secrets = new EncryptedSecretStore("test-only-encryption-key");
  const puts: string[] = [];
  let rowCipher: string | undefined = initial ? "cipher-0" : undefined;
  const store = {
    isRemote: (ref: string) => secrets.isRemote(ref),
    put: async (
      plaintext: string,
      context: Parameters<EncryptedSecretStore["put"]>[1],
      options?: Parameters<EncryptedSecretStore["put"]>[2],
    ) => {
      puts.push(plaintext);
      return secrets.put(plaintext, context, options);
    },
    delete: (ref: string, context: Parameters<EncryptedSecretStore["delete"]>[1]) =>
      secrets.delete(ref, context),
    load: (ref: string, context: Parameters<EncryptedSecretStore["load"]>[1]) =>
      secrets.load(ref, context),
  };
  const tx = {
    integrationProviderConfig: {
      findUnique: async () => (rowCipher ? { ciphertext: rowCipher } : null),
      upsert: async ({
        create,
        update,
      }: {
        create: { ciphertext: string };
        update: { ciphertext: string };
      }) => {
        rowCipher = update.ciphertext ?? create.ciphertext;
        return { ciphertext: rowCipher };
      },
      delete: async () => {
        rowCipher = undefined;
      },
    },
  };
  const deps = {
    prisma: {
      user: {
        findUnique: async () => ({
          email: "admin@example.test",
          emailVerified: true,
          serverAdmin: true,
          deactivatedAt: null,
          accountTeardownStarted: false,
        }),
      },
      $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx),
    },
    secrets: store,
    jobs: {},
    env: { adminEmails: ["admin@example.test"] },
    defaults: {
      saved: async () => {
        if (!rowCipher) return undefined;
        if (!puts.length) return { ciphertext: rowCipher, clients: initial };
        return {
          ciphertext: rowCipher,
          clients: parseMcpOAuthDefaultClients(puts.at(-1), "Saved default clients"),
        };
      },
      usesFallback: async () => false,
    },
  } as unknown as McpDefaultClientDeps;
  const actor: Actor = {
    userId: "admin",
    spaceId: "space",
    email: "admin@example.test",
    isDeploymentOwner: false,
  };
  const save = (input: Partial<McpDefaultOAuthClientInput> = {}) =>
    saveMcpDefaultClient(deps, actor, {
      issuer: "https://issuer.example",
      clientId: "fake-client",
      servers: ["https://mcp.example.test"],
      ...input,
    });
  const storedSecret = () => {
    const raw = puts.at(-1);
    if (!raw) return undefined;
    return parseMcpOAuthDefaultClients(raw, "Saved default clients")[ISSUER]?.client_secret;
  };
  return { save, storedSecret };
}

describe("saveMcpDefaultClient", () => {
  it("keeps the stored default client secret when the edit sends eight spaces", async () => {
    const { save, storedSecret } = harness();
    const saved = await save({ clientSecret: "        " });
    expect(saved.clients[0]?.secretSaved).toBe(true);
    expect(storedSecret()).toBe("fake-client-secret");
    expect(JSON.stringify(saved)).not.toContain("fake-client-secret");
  });

  it("keeps the stored default client secret when the edit sends shorter whitespace", async () => {
    const { save, storedSecret } = harness();
    await save({ clientSecret: "   " });
    expect(storedSecret()).toBe("fake-client-secret");
    await save({ clientSecret: "\t\n  " });
    expect(storedSecret()).toBe("fake-client-secret");
  });

  it("keeps the stored default client secret when the edit omits it", async () => {
    const { save, storedSecret } = harness();
    await save();
    expect(storedSecret()).toBe("fake-client-secret");
  });

  it("replaces the stored default client secret with a non-blank value as typed", async () => {
    const { save, storedSecret } = harness();
    await save({ clientSecret: "  new-secret  " });
    expect(storedSecret()).toBe("  new-secret  ");
  });

  it("does not keep the previous secret when the client ID changes and the secret is blank", async () => {
    const { save, storedSecret } = harness();
    await save({ clientId: "other-client", clientSecret: "        " });
    expect(storedSecret()).toBeUndefined();
  });
});
