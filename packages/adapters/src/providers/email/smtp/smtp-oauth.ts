import { errorStatus, retry } from "@rakazo/core";
import type { SMTPTransportOptions } from "nodemailer";
import { providerHttpJson } from "../../../network/provider-http.js";

/** Covers every attempt: the SMTP connection is already open and sign-up awaits the email. */
const TOKEN_DEADLINE_MS = 10_000;
const RENEW_BEFORE_EXPIRY_MS = 60_000;

/**
 * Access tokens from the OAuth 2.0 client-credentials grant, kept in memory. The SMTP URL's
 * `oauthTokenUrl` and `oauthClientId` parameters turn it on: the URL's user is then the mailbox
 * and its password the client secret.
 */
export class SmtpOAuthTokens {
  private token?: { value: string; renewAt: number };

  private constructor(
    readonly transportOptions: SMTPTransportOptions,
    private readonly tokenUrl: string,
    private readonly form: Record<string, string>,
    private readonly retryDelaysMs: readonly number[],
  ) {}

  /** Undefined when the URL has no `oauth*` parameter. */
  static fromUrl(smtpUrl: string, retryDelaysMs: readonly number[]): SmtpOAuthTokens | undefined {
    const url = new URL(smtpUrl);
    const names = [...url.searchParams.keys()].filter((name) => /^oauth/i.test(name));
    if (names.length === 0) return undefined;
    const tokenUrl = url.searchParams.get("oauthTokenUrl");
    const clientId = url.searchParams.get("oauthClientId");
    const scope = url.searchParams.get("oauthScope");
    if (!tokenUrl || !clientId || !url.username || !url.password) {
      throw new Error(
        "SMTP_URL with OAuth needs a user, the client secret as its password, oauthTokenUrl and oauthClientId",
      );
    }
    if (!URL.canParse(tokenUrl) || new URL(tokenUrl).protocol !== "https:") {
      throw new Error("oauthTokenUrl in SMTP_URL must use https://");
    }
    const form = {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: decodeSecret(url.password),
      ...(scope ? { scope } : {}),
    };
    for (const name of names) url.searchParams.delete(name);
    url.password = "";
    const tokens: SmtpOAuthTokens = new SmtpOAuthTokens(
      {
        url: url.href,
        auth: {
          type: "OAuth2",
          provisionCallback: (_user, renew, done) => {
            if (renew) tokens.forget();
            // Already expired for Nodemailer, so it asks each time and only this class caches.
            void tokens.accessToken().then((token) => done(null, token, 1), done);
          },
        },
      },
      tokenUrl,
      form,
      retryDelaysMs,
    );
    return tokens;
  }

  forget(): void {
    this.token = undefined;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.renewAt > Date.now()) return this.token.value;
    const signal = AbortSignal.timeout(TOKEN_DEADLINE_MS);
    try {
      const body = await retry(
        () =>
          providerHttpJson<{ access_token?: string; expires_in?: number | string }>({
            url: this.tokenUrl,
            method: "POST",
            rawBody: new URLSearchParams(this.form),
            signal,
          }),
        { attempts: this.retryDelaysMs.length + 1, delayMs: this.retryDelaysMs, signal },
      );
      if (!body.access_token) throw new Error("No access token in the response");
      const lifetimeMs = body.expires_in ? Number(body.expires_in) * 1_000 : Infinity;
      const renewAt = Date.now() + lifetimeMs - RENEW_BEFORE_EXPIRY_MS;
      this.token = { value: body.access_token, renewAt };
      return body.access_token;
    } catch (error) {
      // The original error is dropped because a parse failure quotes the response, token included.
      const status = errorStatus(error);
      throw new Error(`SMTP OAuth token request failed${status ? ` (HTTP ${status})` : ""}`);
    }
  }
}

function decodeSecret(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error("The client secret in SMTP_URL must be percent-encoded");
  }
}
