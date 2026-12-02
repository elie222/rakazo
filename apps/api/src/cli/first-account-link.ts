import { unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { firstAccountLink } from "../auth/first-account-link.js";
import { loadEnv } from "../env.js";

await unwrapEnvFromKeyManager();
const env = loadEnv();
if (!env.firstAccountSetup) {
  throw new Error("Configure first-account setup before generating a link");
}
process.stdout.write(`${firstAccountLink(new URL(env.webOrigin).origin, env.authSecret).href}\n`);
