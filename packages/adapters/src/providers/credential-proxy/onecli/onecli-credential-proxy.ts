import type {
  AdapterContext,
  CredentialProxyProvider,
  CredentialProxySession,
  CredentialProxySignUp,
} from "@rakazo/adapter-kit";
import { CredentialProxyRefused, CredentialProxySignUpEnded } from "@rakazo/adapter-kit";

/** OneCLI caps an agent's name at this many characters. */
const AGENT_NAME_MAX_LENGTH = 64;

/** A name OneCLI takes: no control characters, cut to its length limit. */
function agentName(name: string): string | undefined {
  const plain = name.replace(/\p{Cc}+/gu, " ").trim();
  return [...plain].slice(0, AGENT_NAME_MAX_LENGTH).join("").trim() || undefined;
}

/** OneCLI's agent gateway. Its SDK loads on first use, so deployments without it never load it. */
export class OneCliCredentialProxy implements CredentialProxyProvider {
  readonly id = "onecli";
  readonly displayName = "OneCLI";
  readonly credentialName = "onecli-agent-credential";

  constructor(private readonly options: { baseUrl?: string } = {}) {}

  async session(credential: string, context: AdapterContext): Promise<CredentialProxySession> {
    const { OneCLI, OneCLIApiError } = await import("@onecli-sh/sdk");
    let client: ReturnType<typeof OneCLI.agent>;
    try {
      client = OneCLI.agent({ credential, url: this.options.baseUrl });
    } catch (error) {
      // Only an agent credential is taken; a managing key or a malformed value fails here.
      throw new CredentialProxyRefused({ cause: error });
    }
    try {
      const agent = await client.sandbox({ signal: context.signal });
      return {
        env: agent.env,
        // SSL_CERT_FILE is the bundle the setup writes, so a computer that has it skips the setup.
        setupCommand: `test -s "$SSL_CERT_FILE" || { ${agent.setupCommand}; }`,
      };
    } catch (error) {
      if (error instanceof OneCLIApiError && error.statusCode === 401) {
        throw new CredentialProxyRefused({ cause: error });
      }
      throw error;
    }
  }

  async signUp(request: { name: string }): Promise<CredentialProxySignUp> {
    const { OneCLI, OneCLIApiError, OneCLIError } = await import("@onecli-sh/sdk");
    const signup = await OneCLI.signUp(
      { name: agentName(request.name), kind: "rakazo" },
      { url: this.options.baseUrl },
    );
    const expiresAt = new Date(signup.expiresAt);
    return {
      verificationUrl: signup.verificationUrl,
      userCode: signup.userCode,
      expiresAt,
      async wait(signal) {
        try {
          return (await signup.wait({ signal })).credential;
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
