import { z } from "zod";

export const signInProviderSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  presentation: z
    .object({
      variant: z.enum(["solid", "outline"]),
      mark: z
        .object({
          viewBox: z.string().max(64),
          paths: z
            .array(
              z.object({
                d: z.string().max(4096),
                /** Brand color; omitted paths follow the button's text color. */
                fill: z
                  .string()
                  .regex(/^#[0-9a-fA-F]{6}$/)
                  .optional(),
              }),
            )
            .max(8),
        })
        .optional(),
    })
    .optional(),
});
export type SignInProvider = z.infer<typeof signInProviderSchema>;

/** Where a sign-in in the browser returns to the Exact alpha, which installs beside the Rakazo app. */
export const EXACT_SIGN_IN_CALLBACK_URL = "rakazo-exact://sign-in";

/** Where the desktop app's single sign-on returns from the user's browser with a one-time code. */
export const DESKTOP_SSO_RETURN_URL = "rakazo://sso";

/** Where the mobile app's single sign-on returns: a sign-in, and a link or identity check in settings. */
export const MOBILE_SSO_RETURN_URLS = ["rakazo://sign-in", "rakazo://account"] as const;

/** Readable by the sign-in page; set only after a sign-in succeeds. Holds a provider id or `email`. */
export const LAST_SIGN_IN_COOKIE = "rakazo_last_sign_in";

/** The chooser button a remembered sign-in method belongs to: a provider id, or `email`. */
export function lastSignInChoice(method: string | null | undefined): string | null {
  if (!method) return null;
  return method === "email" || method === "email-otp" ? "email" : method;
}

export const authCapabilitiesSchema = z.object({
  sso: z
    .object({
      name: z.string().min(1),
      availability: z.enum(["available", "unavailable", "checking"]),
    })
    .nullable(),
  /**
   * Sign-in buttons. Older servers omit it; clients then show `sso` alone.
   * An empty list means this server configured none.
   */
  providers: z.array(signInProviderSchema).max(8).optional(),
  passwordAuth: z.boolean(),
  passwordReset: z.boolean(),
  resetUrl: z.string().url().nullable(),
  // Older servers omit this field; clients treat omission as unavailable.
  emailCode: z.boolean().optional(),
  phonePairing: z.boolean().optional(),
  /** Whether this request may create an account on the app-managed local stack. Omitted by other servers. */
  registrationOpen: z.boolean().optional(),
  firstAccountSetup: z.boolean().optional(),
  billing: z.boolean().optional(),
  /** WebAuthn relying party ID; null or omitted when this server does not offer passkeys. */
  passkeyRpId: z.string().min(1).nullable().optional(),
  /** Native apps this domain vouches for; omitted by older servers, which means none. */
  nativePasskeys: z.object({ ios: z.boolean(), android: z.boolean() }).optional(),
  /** Browser passkey sign-in page for unassociated native clients; omitted by older servers. */
  passkeySignInUrl: z.string().url().nullable().optional(),
  /** Crisp chat on the paywall; null or omitted when the deployment offers none. */
  crispWebsiteId: z.string().min(1).nullable().optional(),
  /** A shared account whose login is public, offered on sign-in and sign-up; only throwaway demo servers set it. */
  demoAccount: z
    .object({ email: z.string().min(1), password: z.string().min(1) })
    .nullable()
    .optional(),
});
export type AuthCapabilities = z.infer<typeof authCapabilitiesSchema>;

/**
 * The buttons on sign-in. A server that lists `providers` wins, including an empty list.
 * Older servers only had `sso`.
 */
export function signInProviders(capabilities: {
  sso: { name: string } | null;
  providers?: SignInProvider[] | undefined;
}): SignInProvider[] {
  if (capabilities.providers) return capabilities.providers;
  return capabilities.sso ? [{ id: "oidc", name: capabilities.sso.name }] : [];
}

/** Organization SSO is secondary alongside personal providers, and prominent on SSO-only servers. */
export function signInProviderGroups(providers: SignInProvider[]) {
  const alongsidePersonal = providers.some((provider) => provider.id !== "oidc");
  return {
    primary: alongsidePersonal ? providers.filter((provider) => provider.id !== "oidc") : providers,
    secondary: alongsidePersonal ? providers.filter((provider) => provider.id === "oidc") : [],
  };
}

export const accountSecuritySchema = z.object({
  hasPassword: z.boolean(),
  // Older servers omit this field; clients treat omission as enabled.
  passwordChangeEnabled: z.boolean().optional(),
  freshOidcAuth: z.boolean(),
  recentDeletionAuth: z.boolean().optional(),
  googleDeletion: z.boolean().optional(),
  ssoLinked: z.boolean(),
  linkedProviderIds: z.array(z.string()).optional(),
  emailDeletion: z.boolean(),
  sso: z.object({ name: z.string().min(1) }).nullable(),
});
export type AccountSecurity = z.infer<typeof accountSecuritySchema>;

/** Accounts one browser stays signed in to at once, the one in use included. */
export const MAX_SIGNED_IN_ACCOUNTS = 10;

/** Other accounts this browser is signed in to, most recently used first. */
export const switchableAccountsSchema = z.array(
  z.object({
    id: z.string().min(1),
    name: z.string(),
    email: z.string(),
    image: z.string().nullable(),
  }),
);
export type SwitchableAccount = z.infer<typeof switchableAccountsSchema>[number];

/** Only a complete pre-SSO shape may opt into password-only compatibility. */
export const legacyAuthCapabilitiesSchema = authCapabilitiesSchema
  .omit({ sso: true, passwordAuth: true })
  .strict()
  .transform((value) => ({ ...value, passwordAuth: true, sso: null }));

/** Pre-SSO servers only had credential accounts and password-protected deletion. */
export const legacyAccountSecurity: AccountSecurity = {
  hasPassword: true,
  passwordChangeEnabled: true,
  freshOidcAuth: false,
  ssoLinked: false,
  emailDeletion: false,
  sso: null,
};

/**
 * The RPC error code for a sensitive action the session must confirm its
 * identity for first. Clients confirm, then retry the action once.
 */
export const IDENTITY_CONFIRMATION_REQUIRED = "IDENTITY_CONFIRMATION_REQUIRED";

export function isIdentityConfirmationRequired(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === IDENTITY_CONFIRMATION_REQUIRED
  );
}

/**
 * Runs an action that may need a recent identity confirmation. When the server asks for one,
 * `confirm` prompts; once confirmed, the action is retried a single time.
 * A dismissed prompt rethrows the server's error.
 */
export async function runWithIdentityConfirmation<T>(
  action: () => Promise<T>,
  confirm: () => Promise<boolean>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!isIdentityConfirmationRequired(error) || !(await confirm())) throw error;
  }
  return action();
}

/** Only organization SSO supports verifiable fresh authentication. */
export function identityConfirmationProviders(security: AccountSecurity): SignInProvider[] {
  return security.sso && security.ssoLinked ? [{ id: "oidc", name: security.sso.name }] : [];
}

export function deletionConfirmed(security: AccountSecurity) {
  return Boolean(security.recentDeletionAuth || (!security.hasPassword && security.freshOidcAuth));
}
export function deletionProviders(security: AccountSecurity): SignInProvider[] {
  const providers = identityConfirmationProviders(security);
  if (security.googleDeletion) providers.push({ id: "google", name: "Google" });
  return providers;
}
