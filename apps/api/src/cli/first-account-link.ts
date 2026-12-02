import { unwrapEnvFromKeyManager, webOriginFromEnv } from "@rakazo/adapters";
import { secureHttpOrigin } from "@rakazo/contracts";
import { resolveAuthSecret } from "@rakazo/core/node/secrets-guard";
import { firstAccountLink } from "../auth/first-account-link.js";

await unwrapEnvFromKeyManager();
const origin = secureHttpOrigin(webOriginFromEnv(process.env));
if (
  process.env.RAKAZO_FIRST_ACCOUNT_SETUP !== "true" ||
  process.env.SIGNUPS_ENABLED?.trim().toLowerCase() !== "false" ||
  !origin
) {
  throw new Error("Configure first-account setup before generating a link");
}
process.stdout.write(`${firstAccountLink(origin, resolveAuthSecret(process.env)).href}\n`);
