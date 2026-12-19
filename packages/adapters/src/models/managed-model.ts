import type { ManagedModelPolicy } from "@rakazo/contracts";
import { managedModelMatches, managedModelPolicy } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";

/** The managed model and whether matching accounts must use it alone. */
type ManagedModelSelection = {
  provider: string;
  modelId: string;
  only: boolean;
};

export function managedModelSelection(
  policy: ManagedModelPolicy | null = managedModelPolicy(),
): ManagedModelSelection | null {
  return policy ? { provider: policy.provider, modelId: policy.modelId, only: policy.only } : null;
}

/**
 * The managed model when the account matches the deployment's rule, else null.
 * A rule without terms matches every account.
 */
export async function managedModelForUser(
  prisma: Pick<PrismaClient, "user">,
  scope: { userId: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<ManagedModelSelection | null> {
  const policy = managedModelPolicy(env);
  if (!policy) return null;
  const selection = managedModelSelection(policy);
  if (!policy.rules.length) return selection;
  const user = await prisma.user.findUnique({
    where: { id: scope.userId },
    select: { email: true, accounts: { select: { providerId: true } } },
  });
  if (
    !user ||
    !managedModelMatches(policy, {
      email: user.email,
      signInMethods: user.accounts.map((account) => account.providerId),
    })
  )
    return null;
  return selection;
}

/** Deployment model defaults that carry the managed model for this account. */
export async function managedModelDefaults(
  prisma: Pick<PrismaClient, "user">,
  scope: { userId: string },
): Promise<{ managedModel?: { provider: string; modelId: string }; managedOnly?: boolean }> {
  const managed = await managedModelForUser(prisma, scope);
  if (!managed) return {};
  return {
    managedModel: { provider: managed.provider, modelId: managed.modelId },
    ...(managed.only ? { managedOnly: true } : {}),
  };
}
