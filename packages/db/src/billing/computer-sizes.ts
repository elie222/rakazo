import type { ByokTier, ComputerBrowser, ComputerSize, LocalComputerSize } from "@rakazo/contracts";
import {
  ByokTierSchema,
  ComputerBrowserSchema,
  ComputerSizeSchema,
  computerSizesUpTo,
} from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import type { FreeByokTiers } from "./billing.js";
import { activeFreeByokTier, FREE_BYOK_ACCOUNT_SELECT, hasBillingAccess } from "./billing.js";
import { byokTierComputerSize } from "./billing-configuration.js";

/**
 * The own-key tier an organization's computers get: a live own-key subscription's tier, whatever
 * pays for its models (a top-up switches those to credits), else Standard while it uses its own
 * key. Credit organizations without an own-key subscription get none.
 */
function byokTierOf(
  mode: string | null | undefined,
  billing:
    | { status: string | null; byokTier: string | null; byokPriceCents: number | null }
    | null
    | undefined,
): ByokTier | null {
  const live = hasBillingAccess(billing?.status ?? null);
  if (mode !== "byok" && !(live && billing?.byokPriceCents)) return null;
  return (live && ByokTierSchema.safeParse(billing?.byokTier).data) || "standard";
}

/** What `allowedComputerSizes` reads from an organization. */
export const COMPUTER_SIZE_PLAN_SELECT = {
  modelCredits: { select: FREE_BYOK_ACCOUNT_SELECT },
  billing: { select: { status: true, byokTier: true, byokPriceCents: true } },
} as const;

type ComputerSizePlan =
  | {
      modelCredits: FreeByokTiers | null;
      billing: {
        status: string | null;
        byokTier: string | null;
        byokPriceCents: number | null;
      } | null;
    }
  | null
  | undefined;

/** The sizes an organization's plan lets its computers run at, smallest first. */
export function allowedComputerSizes(
  organization: ComputerSizePlan,
  now = new Date(),
): ComputerSize[] {
  const tier =
    activeFreeByokTier(organization?.modelCredits, organization?.billing?.status ?? null, now)
      ?.tier ?? byokTierOf(organization?.modelCredits?.mode, organization?.billing);
  return computerSizesUpTo(tier ? byokTierComputerSize(tier) : "standard");
}

/** A stored size the plan no longer allows runs at the largest size it does allow. */
export function effectiveComputerSize(stored: string, allowed: readonly ComputerSize[]) {
  const size = ComputerSizeSchema.catch("standard").parse(stored);
  return allowed.includes(size) ? size : (allowed.at(-1) ?? "standard");
}

/**
 * The size a computer is set to, before plan limits: a size chosen for it alone before sizes
 * were set per account (anything but Standard), else its Space's, else its owner's.
 */
export function chosenComputerSize(computer: {
  size: string;
  spaceSize: string | null | undefined;
  ownerSize: string | null | undefined;
}): string {
  if (computer.size !== "standard") return computer.size;
  return computer.spaceSize ?? computer.ownerSize ?? "standard";
}

/** The size and trial status the computer starts at next, within its organization's plan. */
export async function planComputerStart(
  prisma: Pick<PrismaClient, "computer" | "user">,
  computerId: string,
): Promise<{
  size: ComputerSize;
  trial: boolean;
  browser?: ComputerBrowser;
  localSize?: LocalComputerSize;
}> {
  const computer = await prisma.computer.findUnique({
    where: { id: computerId },
    select: {
      size: true,
      userId: true,
      scope: true,
      bots: { select: { localComputerMemoryGb: true, localComputerCpus: true } },
      space: {
        select: {
          computerSize: true,
          computerBrowser: true,
          organization: { select: COMPUTER_SIZE_PLAN_SELECT },
        },
      },
    },
  });
  if (!computer) return { size: "standard", trial: false };
  const owner = await prisma.user.findUnique({
    where: { id: computer.userId },
    select: { computerSize: true, localComputerMemoryGb: true, localComputerCpus: true },
  });
  const chosen = chosenComputerSize({
    size: computer.size,
    spaceSize: computer.space.computerSize,
    ownerSize: owner?.computerSize,
  });
  const browser = computer.space.computerBrowser;
  const bot = computer.scope === "dedicated" ? computer.bots[0] : undefined;
  return {
    ...(browser ? { browser: ComputerBrowserSchema.safeParse(browser).data } : {}),
    localSize: {
      memoryGb: bot?.localComputerMemoryGb ?? owner?.localComputerMemoryGb ?? null,
      cpus: bot?.localComputerCpus ?? owner?.localComputerCpus ?? null,
    },
    size: effectiveComputerSize(chosen, allowedComputerSizes(computer.space.organization)),
    trial: computer.space.organization?.billing?.status === "trialing",
  };
}

/** The size the computer starts at next: the size chosen for it, within its organization's plan. */
export async function planComputerSize(
  prisma: Pick<PrismaClient, "computer" | "user">,
  computerId: string,
): Promise<ComputerSize> {
  return (await planComputerStart(prisma, computerId)).size;
}
