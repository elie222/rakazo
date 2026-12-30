import type { Prisma } from "../generated/prisma/client.js";

export type DeletedDevSandboxTemplate = {
  kind: string;
  templateRef: string;
  ownConnection: boolean;
  connectionUserId: string | null;
};

export async function listSpaceDevSandboxTemplates(
  tx: Prisma.TransactionClient,
  spaceId: string,
): Promise<DeletedDevSandboxTemplate[]> {
  const rows =
    (await tx.devSandboxTemplate?.findMany({
      where: { spaceId },
      select: { kind: true, providerRef: true, ownConnection: true, connectionUserId: true },
    })) ?? [];
  return rows.map((t) => ({
    kind: t.kind,
    templateRef: t.providerRef,
    ownConnection: t.ownConnection,
    connectionUserId: t.connectionUserId,
  }));
}
