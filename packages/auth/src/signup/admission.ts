import { emailAllowed, filterDisposableDomains, signupPolicyFromEnv } from "@rakazo/core";
import type { AuthEnv } from "../index.js";
import disposableDomains from "./disposable-domains.json" with { type: "json" };

export function signupAdmission(env: AuthEnv) {
  const blockedDomains = env.blockDisposableEmails
    ? new Set(filterDisposableDomains(disposableDomains))
    : undefined;
  const signupEmailAllowed = (email: string, allowlist: string[]) =>
    emailAllowed(email, allowlist) &&
    !blockedDomains?.has(
      email
        .slice(email.lastIndexOf("@") + 1)
        .trim()
        .toLowerCase(),
    );

  /** The signup policy as it applies to the request asking. */
  const admission = (headers: Headers | undefined) => {
    const policy = signupPolicyFromEnv(env);
    return env.admitsSignup && !env.admitsSignup(headers) ? { ...policy, enabled: false } : policy;
  };
  return { admission, signupEmailAllowed };
}
