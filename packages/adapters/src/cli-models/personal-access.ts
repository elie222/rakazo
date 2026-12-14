import { MESSAGING_EMAIL_SUFFIX } from "@autobots/core";
import type { PrismaClient } from "@autobots/db";
import { runAsSystem } from "@autobots/db";

export type PersonalCliAccessCheck = () => Promise<string | undefined>;

export const PERSONAL_CLI_SHARED_REFUSAL =
  "Personal CLI access runs only on a server with one account, because its sign-in belongs to one person.";

/**
 * A CLI sign-in is one person's plan, so the server must not serve anyone else with it. People
 * who only message bots from chat apps have no account to sign in. Checked on every model turn, so a second account is refused at once.
 */
export function personalCliAccessCheck(deps: { prisma: PrismaClient }): PersonalCliAccessCheck {
  return async () => {
    const people = await runAsSystem("check that Personal CLI access serves one person", () =>
      deps.prisma.user.count({
        where: {
          deactivatedAt: null,
          NOT: { email: { endsWith: MESSAGING_EMAIL_SUFFIX } },
          members: { some: { spaceMemberships: { some: {} } } },
        },
      }),
    );
    return people > 1 ? PERSONAL_CLI_SHARED_REFUSAL : undefined;
  };
}
