import type { SecretStore } from "@rakazo/adapter-kit";
import type { PrismaClient } from "@rakazo/db";
import { z } from "zod";

/**
 * The account's memory provider is one sealed record of this kind, owned by the user and no
 * Space, so every Space of theirs can read it. A Space's own `SpaceMemoryConfig` overrides it.
 */
export const ACCOUNT_MEMORY_PROVIDER_KIND = "memory-provider-account";

const AccountMemoryProviderSchema = z.object({
  provider: z.string(),
  settings: z.record(z.string(), z.string()),
  credentials: z.record(z.string(), z.string()),
  defaultMemoryScope: z.enum(["isolated", "shared"]),
});
export type AccountMemoryProviderValue = z.infer<typeof AccountMemoryProviderSchema>;

export interface AccountMemoryProvider extends AccountMemoryProviderValue {
  secret: { id: string; ciphertext: string };
  savedAt: Date;
  accountRefusedAt: Date | null;
}

export function accountMemoryProviderWhere(userId: string) {
  return { userId, spaceId: null, organizationId: null, kind: ACCOUNT_MEMORY_PROVIDER_KIND };
}

/** The record opened but no longer reads as a connection, so connecting again replaces it. */
export class UnreadableAccountMemoryProviderError extends Error {
  constructor(
    readonly secretId: string,
    cause: unknown,
  ) {
    super("Invalid account memory provider data", { cause });
  }
}

export function isUnreadableAccountMemoryProvider(
  error: unknown,
): error is UnreadableAccountMemoryProviderError {
  return error instanceof UnreadableAccountMemoryProviderError;
}

/** The user's account memory provider: the newest record, as a save replaces the older one. */
export async function loadAccountMemoryProvider(
  prisma: Pick<PrismaClient, "secret">,
  secrets: Pick<SecretStore, "load">,
  userId: string,
): Promise<AccountMemoryProvider | null> {
  const row = await prisma.secret.findFirst({
    where: accountMemoryProviderWhere(userId),
    orderBy: { createdAt: "desc" },
    select: { id: true, ciphertext: true, createdAt: true, accountRefusedAt: true },
  });
  if (!row) return null;
  const plaintext = await secrets.load(row.ciphertext, row.id);
  try {
    const value = AccountMemoryProviderSchema.parse(JSON.parse(plaintext));
    return {
      ...value,
      secret: { id: row.id, ciphertext: row.ciphertext },
      savedAt: row.createdAt,
      accountRefusedAt: row.accountRefusedAt ?? null,
    };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new UnreadableAccountMemoryProviderError(row.id, error);
    throw error;
  }
}
