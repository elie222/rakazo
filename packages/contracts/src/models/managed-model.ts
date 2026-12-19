import { canonicalPiProviderId } from "./model-provider.js";

/** Sign-in methods an operator can name in RAKAZO_MANAGED_MODEL_FOR, as account provider ids. */
const SIGN_IN_METHODS = new Set(["credential", "oidc", "google", "apple"]);

type ManagedModelRule = { kind: "domain"; domain: string } | { kind: "signIn"; method: string };

/** The deployment's managed model: one model for the accounts a rule matches. */
export type ManagedModelPolicy = {
  provider: string;
  modelId: string;
  /** Only the matched accounts must use this model; their personal connections are hidden. */
  only: boolean;
  /** Matches every account when empty. */
  rules: ManagedModelRule[];
};

export const MANAGED_MODEL_ENV = {
  provider: "RAKAZO_MANAGED_MODEL_PROVIDER",
  model: "RAKAZO_MANAGED_MODEL",
  for: "RAKAZO_MANAGED_MODEL_FOR",
  only: "RAKAZO_MANAGED_MODEL_ONLY",
} as const;

/**
 * Reads the managed model from the environment shared by the API and worker.
 * Unset until both provider and model are given; a partial or malformed value throws
 * instead of leaving a rule that silently matches nobody.
 */
export function managedModelPolicy(
  env: NodeJS.ProcessEnv = process.env,
): ManagedModelPolicy | null {
  const provider = env[MANAGED_MODEL_ENV.provider]?.trim() ?? "";
  const modelId = env[MANAGED_MODEL_ENV.model]?.trim() ?? "";
  const forValue = env[MANAGED_MODEL_ENV.for]?.trim() ?? "";
  const onlyValue = env[MANAGED_MODEL_ENV.only]?.trim() ?? "";
  if (!provider && !modelId && !forValue && !onlyValue) return null;
  if (!provider || !modelId) {
    throw new Error(
      `${MANAGED_MODEL_ENV.provider} and ${MANAGED_MODEL_ENV.model} must be set together`,
    );
  }
  return {
    provider: canonicalPiProviderId(provider.toLowerCase()),
    modelId,
    only: parseBoolean(MANAGED_MODEL_ENV.only, onlyValue),
    rules: parseRules(forValue),
  };
}

function parseBoolean(name: string, value: string): boolean {
  if (!value) return false;
  const lowered = value.toLowerCase();
  if (["1", "true", "yes", "on"].includes(lowered)) return true;
  if (["0", "false", "no", "off"].includes(lowered)) return false;
  throw new Error(`${name} must be true or false, received "${value}"`);
}

function parseRules(value: string): ManagedModelRule[] {
  if (!value) return [];
  let everyone = false;
  const rules: ManagedModelRule[] = [];
  for (const raw of value.split(",")) {
    const token = raw.trim().toLowerCase();
    if (!token) throw new Error(`${MANAGED_MODEL_ENV.for} must not contain empty entries`);
    // A wildcard anywhere in the list still names every account, not only the other terms.
    if (token === "*" || token === "everyone") {
      everyone = true;
      continue;
    }
    if (token.startsWith("@")) {
      const domain = token.slice(1);
      if (!/^[a-z0-9.-]+$/.test(domain) || domain.startsWith(".") || domain.endsWith(".")) {
        throw new Error(
          `${MANAGED_MODEL_ENV.for} expects an email domain like @example.com, received "${raw.trim()}"`,
        );
      }
      rules.push({ kind: "domain", domain });
      continue;
    }
    if (!SIGN_IN_METHODS.has(token)) {
      throw new Error(
        `${MANAGED_MODEL_ENV.for} expects @domain, ${[...SIGN_IN_METHODS].join(", ")} or everyone, received "${raw.trim()}"`,
      );
    }
    rules.push({ kind: "signIn", method: token });
  }
  return everyone ? [] : rules;
}

/** Whether the account falls under the managed model, by its email domain or a sign-in method. */
export function managedModelMatches(
  policy: Pick<ManagedModelPolicy, "rules">,
  account: { email?: string | null; signInMethods?: readonly string[] },
): boolean {
  if (!policy.rules.length) return true;
  const email = account.email?.trim().toLowerCase() ?? "";
  const domain = email.includes("@") ? email.slice(email.lastIndexOf("@") + 1) : "";
  const methods = new Set((account.signInMethods ?? []).map((method) => method.toLowerCase()));
  return policy.rules.some((rule) =>
    rule.kind === "domain" ? domain === rule.domain : methods.has(rule.method),
  );
}
