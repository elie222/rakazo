import type { PrismaClient } from "@autobots/db";
import { vi } from "vitest";

/** One stored copy of an account's sign-in, as its secret row and the secret store hold it. */
export function storedSignIn(grant: object, provider = "boat") {
  const store = new Map<string, string>([
    ["cipher-1", JSON.stringify({ provider, values: {}, grant })],
  ]);
  const row = { ciphertext: "cipher-1", userId: "user-1" };
  const tx = {
    $executeRaw: vi.fn(async () => 0),
    secret: {
      findUnique: vi.fn(async () => row),
      update: vi.fn(async ({ data }: { data: { ciphertext: string } }) => {
        row.ciphertext = data.ciphertext;
      }),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
  } as unknown as PrismaClient;
  let written = 0;
  const secrets = {
    load: async (ciphertext: string) => store.get(ciphertext)!,
    put: async (plaintext: string) => {
      const ciphertext = `cipher-${++written + 1}`;
      store.set(ciphertext, plaintext);
      return { id: "secret-1", ref: ciphertext, ciphertext };
    },
  };
  const saved = () => JSON.parse(store.get(row.ciphertext)!).grant;
  return { prisma, secrets, saved };
}
