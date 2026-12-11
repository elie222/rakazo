import type {
  AdapterContext,
  CredentialProxyProvider,
  CredentialProxySession,
  CredentialProxySignUp,
} from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxySignUpEnded,
  CredentialProxyWrongKind,
} from "@rakazo/adapter-kit";

/** OneCLI caps an agent session's name at this many UTF-16 code units. */
const SESSION_NAME_MAX_LENGTH = 64;

/** What every setting of OneCLI's own CLI and SDK starts with. */
const ONECLI_SETTINGS = "ONECLI_";

/** A name OneCLI takes: no control or invisible characters, cut to its limit between characters. */
function sessionName(name: string): string | undefined {
  const plain = name
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\p{Cf}/gu, "")
    .trim();
  let cut = "";
  for (const char of plain) {
    if (cut.length + char.length > SESSION_NAME_MAX_LENGTH) break;
    cut += char;
  }
  return cut.trim() || undefined;
}

/** OneCLI's agent gateway. Its SDK loads on first use, so deployments without it never load it. */
export class OneCliCredentialProxy implements CredentialProxyProvider {
  readonly id = "onecli";
  readonly displayName = "OneCLI";
  readonly credentialName = "onecli-agent-credential";

  constructor(private readonly options: { baseUrl?: string } = {}) {}

  async session(credential: string, context: AdapterContext): Promise<CredentialProxySession> {
    const { OneCLI, OneCLIApiError } = await import("@onecli-sh/sdk");
    let client: ReturnType<typeof OneCLI.agentSession>;
    try {
      client = OneCLI.agentSession({ token: credential, url: this.options.baseUrl });
    } catch (error) {
      // Only an agent session's token is taken; an API key, an auth key or a malformed value
      // fails here, unsent.
      throw new CredentialProxyWrongKind({ cause: error });
    }
    try {
      const session = await client.sandbox({ signal: context.signal });
      // ONECLI_* names are for OneCLI's own CLI and SDK in the sandbox, not for the proxy.
      const own = (key: string) => key.startsWith(ONECLI_SETTINGS);
      const entries = Object.entries(session.env);
      return {
        env: Object.fromEntries(entries.filter(([key]) => !own(key))),
        defaultEnv: Object.fromEntries(entries.filter(([key]) => own(key))),
        // Such as an owner's own ONECLI_API_KEY or ONECLI_AUTH_KEY, which OneCLI's CLI reads.
        defaultEnvPrefix: ONECLI_SETTINGS,
        // SSL_CERT_FILE is the bundle the setup writes, so a computer that has it skips the setup.
        setupCommand: `test -s "$SSL_CERT_FILE" || { ${session.setupCommand}; }`,
        expiresAt: session.expiresAt === null ? null : new Date(session.expiresAt),
      };
    } catch (error) {
      if (error instanceof OneCLIApiError && error.statusCode === 401) {
        // Its starter cannot use the vault now: the same token works again once they can.
        if (error.code === "session_paused") throw new CredentialProxyPaused({ cause: error });
        // The session ended or ran out.
        throw new CredentialProxyRefused({ cause: error });
      }
      throw error;
    }
  }

  async signUp(request: { name: string }, context: AdapterContext): Promise<CredentialProxySignUp> {
    const { OneCLI, OneCLIApiError, OneCLIError } = await import("@onecli-sh/sdk");
    // The run may end while the SDK loads: no request is sent after.
    context.signal.throwIfAborted();
    const started = await OneCLI.requestSession(
      { name: sessionName(request.name), kind: "rakazo" },
      { url: this.options.baseUrl },
    );
    const expiresAt = new Date(started.expiresAt);
    return {
      verificationUrl: started.verificationUrl,
      userCode: started.userCode,
      expiresAt,
      async wait(signal) {
        try {
          const session = await started.wait({ signal });
          return {
            credential: session.token,
            expiresAt: session.expiresAt === null ? null : new Date(session.expiresAt),
          };
        } catch (error) {
          // The SDK reports a cancelled wait as its own error; the caller's signal says it was.
          signal.throwIfAborted();
          const code = error instanceof OneCLIApiError ? error.code : undefined;
          if (code === "access_denied") {
            throw new CredentialProxySignUpEnded("denied", { cause: error });
          }
          // Over its time, or no longer known to the server (a 401 the SDK wraps).
          const forgotten =
            error instanceof OneCLIError &&
            error.cause instanceof OneCLIApiError &&
            error.cause.statusCode === 401;
          if (code === "expired_token" || forgotten || Date.now() >= expiresAt.getTime()) {
            throw new CredentialProxySignUpEnded("expired", { cause: error });
          }
          // Not reaching OneCLI, for one: the sign-up lasts, and waiting again goes on.
          throw error;
        }
      },
    };
  }
}
