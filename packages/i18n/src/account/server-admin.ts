import { t } from "@lingui/core/macro";
import type { Me } from "@rakazo/contracts";
import { shellQuote } from "@rakazo/core";

export function serverAdminCopy(setup: NonNullable<Me["serverAdminSetup"]>, email: string) {
  if (setup.role === "admin") return { title: t`You're a server admin` };
  if (setup.role === "verify")
    return { title: t`Verify your email to activate server admin access.` };
  const first = setup.role === "unconfigured";
  return {
    title: first ? t`No server admin configured` : t`You're not a server admin`,
    detail: first
      ? t`An admin can set up chat apps and the default model for everyone.`
      : t`Ask your server operator for access to shared settings.`,
    action: first ? t`Set up admin` : t`How to get access`,
    instructions: setup.needsVerification
      ? t`Verify your email first. Then run this in the API container and reload Settings.`
      : t`Run this in the API container and reload Settings.`,
    command: `${setup.standalone ? "sh /run/rakazo-secrets/start " : ""}node dist/cli/admin.js server-admin grant ${shellQuote(email)}`,
  };
}
