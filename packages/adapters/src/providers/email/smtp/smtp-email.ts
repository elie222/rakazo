import type { TransactionalEmail, TransactionalEmailProvider } from "@rakazo/adapter-kit";
import { EmailRecipientRejectedError } from "@rakazo/adapter-kit";
import { retry, settleWithTimeout } from "@rakazo/core";
import type { NodemailerError, Transporter } from "nodemailer";
import nodemailer from "nodemailer";
import { SmtpOAuthTokens } from "./smtp-oauth.js";

/**
 * Nodemailer waits up to 2 minutes to connect and 10 minutes on an idle socket,
 * and sign-up awaits the verification email. `SMTP_URL` query parameters win.
 */
const SMTP_TIMEOUTS_MS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 30_000,
};
/** Timeouts that can only fire before the message is handed to the server. */
const SETUP_TIMEOUTS = new Set<NodemailerError["timeoutType"]>([
  "CONNECT_TIMEOUT",
  "GREETING_TIMEOUT",
  "UPGRADE_TIMEOUT",
]);
/** Socket errors that only `connect()` raises, so no message was sent yet. */
const CONNECT_ERRNOS = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);

export interface SmtpEmailConfig {
  url: string;
  from: string;
  replyTo?: string;
}

interface SmtpEmailDependencies {
  transport?: Transporter;
  createTransport?: (url: string) => Transporter;
  retryDelaysMs?: readonly number[];
  drainTimeoutMs?: number;
  sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

/** SMTP delivery works with SES, Resend, and self-hosted mail servers. */
export class SmtpEmailProvider implements TransactionalEmailProvider {
  private readonly transport: Transporter;
  private readonly tokens?: SmtpOAuthTokens;
  private readonly retryDelaysMs: readonly number[];
  private readonly drainTimeoutMs: number;
  private readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly shutdown = new AbortController();
  private accepting = true;
  private draining?: Promise<void>;

  constructor(
    private readonly config: SmtpEmailConfig,
    dependencies: SmtpEmailDependencies = {},
  ) {
    const secureUrl = secureSmtpUrl(config.url);
    const protocol = safeProtocol(secureUrl);
    if (protocol !== "smtp:" && protocol !== "smtps:") {
      throw new Error("SMTP_URL must use smtp:// or smtps://");
    }
    if (!config.from.trim()) throw new Error("EMAIL_FROM is required when SMTP_URL is configured");
    this.retryDelaysMs = dependencies.retryDelaysMs ?? [250, 1_000];
    this.tokens = SmtpOAuthTokens.fromUrl(secureUrl, this.retryDelaysMs);
    this.transport =
      dependencies.transport ??
      (this.tokens
        ? nodemailer.createTransport(this.tokens.transportOptions)
        : (dependencies.createTransport ?? nodemailer.createTransport)(secureUrl));
    this.drainTimeoutMs = dependencies.drainTimeoutMs ?? 10_000;
    this.sleep = dependencies.sleep;
  }

  describe() {
    return {
      id: "smtp",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { transactional: true },
    };
  }

  send(message: TransactionalEmail): Promise<void> {
    if (!this.accepting) return Promise.reject(new Error("SMTP provider is shutting down"));
    const delivery = this.deliver(message);
    this.inFlight.add(delivery);
    void delivery.then(
      () => this.inFlight.delete(delivery),
      () => this.inFlight.delete(delivery),
    );
    return delivery;
  }

  drain(): Promise<void> {
    this.accepting = false;
    this.draining ??= this.finishDrain();
    return this.draining;
  }

  private async finishDrain(): Promise<void> {
    try {
      const deadline = Date.now() + this.drainTimeoutMs;
      while (this.inFlight.size > 0) {
        const completed = await settlesWithin(this.inFlight, Math.max(0, deadline - Date.now()));
        if (completed) continue;
        this.shutdown.abort(new Error("SMTP delivery stopped during shutdown"));
        this.inFlight.clear();
        return;
      }
    } finally {
      try {
        this.transport.close();
      } catch {
        // Cleanup must continue even when the transport cannot close cleanly.
      }
    }
  }

  private async deliver(message: TransactionalEmail): Promise<void> {
    const { signal } = this.shutdown;
    const { sleep, tokens } = this;
    let tokenRenewed = false;
    await retry(
      async () => {
        signal.throwIfAborted();
        try {
          await this.transport.sendMail({
            from: message.from ?? this.config.from,
            to: message.to,
            ...(message.cc?.length ? { cc: message.cc } : {}),
            subject: message.subject,
            text: message.text,
            html: message.html,
            replyTo: message.replyTo ?? this.config.replyTo,
            headers: message.headers,
          });
        } catch (error) {
          const refused = signal.aborted ? undefined : refusedRecipientCode(error);
          if (!refused) throw error;
          throw new EmailRecipientRejectedError(`SMTP server rejected the recipient (${refused})`);
        }
      },
      {
        attempts: this.retryDelaysMs.length + 1,
        delayMs: this.retryDelaysMs,
        retryable: (error) => {
          if (signal.aborted) return false;
          if (!tokens || tokenRenewed || !signInRefused(error)) return retrySafe(error);
          tokens.forget();
          tokenRenewed = true;
          return true;
        },
        delay: sleep && ((delayMs) => sleep(delayMs, signal)),
        signal,
      },
    );
  }
}

function secureSmtpUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return value;
  }
  const parameters = new Map(
    [...parsed.searchParams].map(([key, setting]) => [key.toLowerCase(), setting.toLowerCase()]),
  );
  if (
    parameters.get("ignoretls") === "true" ||
    parameters.get("requiretls") === "false" ||
    parameters.get("tls.rejectunauthorized") === "false" ||
    (parsed.protocol === "smtps:" && parameters.get("secure") === "false")
  ) {
    throw new Error("SMTP_URL cannot disable TLS or certificate verification");
  }
  if (parsed.protocol === "smtp:") parsed.searchParams.set("requireTLS", "true");
  for (const [key, timeoutMs] of Object.entries(SMTP_TIMEOUTS_MS)) {
    if (!parsed.searchParams.has(key)) parsed.searchParams.set(key, String(timeoutMs));
  }
  return parsed.href;
}

/**
 * Retries a temporary 4xx rejection, or a connection that failed before the
 * message could have been sent. A drop after DATA may already have delivered it,
 * so it is not sent twice.
 */
function retrySafe(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, responseCode, timeoutType, originalCode } = error as NodemailerError;
  if (responseCode) return responseCode >= 400 && responseCode < 500;
  if (code === "ETIMEDOUT") return SETUP_TIMEOUTS.has(timeoutType);
  if (code === "ECONNECTION" || code === "ESOCKET") {
    return CONNECT_ERRNOS.has(originalCode ?? "");
  }
  return false;
}

/** A permanent refusal of the credentials, before any message was sent. */
function signInRefused(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { code, responseCode } = error as NodemailerError;
  return code === "EAUTH" && (responseCode ?? 0) >= 500;
}

/** The permanent reply code when the server refused a recipient address, before any data. */
function refusedRecipientCode(error: unknown): number | undefined {
  if (!(error instanceof Error)) return undefined;
  const { code, command, responseCode } = error as NodemailerError;
  if (code !== "EENVELOPE" || command !== "RCPT TO") return undefined;
  return responseCode && responseCode >= 500 ? responseCode : undefined;
}

async function settlesWithin(
  promises: Iterable<Promise<void>>,
  timeoutMs: number,
): Promise<boolean> {
  return (await settleWithTimeout(Promise.allSettled([...promises]), timeoutMs)) === "done";
}

function safeProtocol(value: string): string | undefined {
  try {
    return new URL(value).protocol;
  } catch {
    return undefined;
  }
}
