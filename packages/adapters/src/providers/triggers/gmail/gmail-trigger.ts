import type { KeyObject } from "node:crypto";
import { createPublicKey, verify } from "node:crypto";
import type {
  AppTriggerOAuthExchangeResult,
  AppTriggerProvider,
  AppTriggerRenewInput,
  AppTriggerSubscribeInput,
  AppTriggerSubscriptionResult,
  AppTriggerUnsubscribeInput,
  AppTriggerWebhookOutcome,
  NormalizedAppTriggerEvent,
} from "@rakazo/adapter-kit";
import * as z from "zod";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "openid", "email"].join(
  " ",
);
const PUSH_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const REQUEST_TIMEOUT_MS = 15_000;
const CERTS_TTL_MS = 60 * 60 * 1000;
const CERTS_REFETCH_MS = 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_MESSAGES_PER_PUSH = 25;

export interface GmailTriggerConfig {
  clientId: string;
  clientSecret: string;
  pubsubTopic: string;
  pushAudience: string;
  pushServiceAccount: string;
}

export function gmailTriggerConfigFromEnv(env: {
  GMAIL_OAUTH_CLIENT_ID?: string;
  GMAIL_OAUTH_CLIENT_SECRET?: string;
  GMAIL_PUBSUB_TOPIC?: string;
  GMAIL_PUBSUB_AUDIENCE?: string;
  GMAIL_PUBSUB_SERVICE_ACCOUNT?: string;
  API_URL?: string;
}): GmailTriggerConfig | undefined {
  const clientId = env.GMAIL_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GMAIL_OAUTH_CLIENT_SECRET?.trim();
  const pubsubTopic = env.GMAIL_PUBSUB_TOPIC?.trim();
  const pushServiceAccount = env.GMAIL_PUBSUB_SERVICE_ACCOUNT?.trim();
  if (!clientId || !clientSecret || !pubsubTopic || !pushServiceAccount) return undefined;
  let pushAudience = env.GMAIL_PUBSUB_AUDIENCE?.trim() ?? "";
  if (!pushAudience && env.API_URL?.trim()) {
    try {
      pushAudience = new URL("/api/v1/triggers/webhook/gmail", env.API_URL.trim()).toString();
    } catch {
      return undefined;
    }
  }
  if (!pushAudience) return undefined;
  return {
    clientId,
    clientSecret,
    pubsubTopic,
    pushAudience,
    pushServiceAccount,
  };
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
});

const userInfoSchema = z.object({
  email: z.string().email(),
});

const watchResponseSchema = z.object({
  historyId: z.union([z.string(), z.number()]).transform((v) => String(v)),
  expiration: z.union([z.string(), z.number()]).transform((v) => new Date(Number(v))),
});

const pubsubPushSchema = z.object({
  message: z.object({
    data: z.string().min(1),
    messageId: z.string().optional(),
  }),
});

const gmailNotificationSchema = z.object({
  emailAddress: z.string().email(),
  historyId: z.union([z.string(), z.number()]).transform((v) => String(v)),
});

const pushClaimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  exp: z.number(),
  iat: z.number(),
});

const certsSchema = z.object({
  keys: z.array(z.object({ kid: z.string() }).passthrough()),
});

const historyListSchema = z.object({
  history: z
    .array(
      z.object({
        id: z.union([z.string(), z.number()]).transform((v) => String(v)),
        messagesAdded: z
          .array(
            z.object({
              message: z.object({
                id: z.string().min(1),
                threadId: z.string().optional(),
                labelIds: z.array(z.string()).optional(),
              }),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
  nextPageToken: z.string().optional(),
  historyId: z
    .union([z.string(), z.number()])
    .transform((v) => String(v))
    .optional(),
});

const messageMetadataSchema = z.object({
  id: z.string().min(1),
  threadId: z.string().optional(),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  internalDate: z.string().optional(),
  payload: z
    .object({
      headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
    })
    .optional(),
});

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function base64UrlText(part: string): string {
  return Buffer.from(part, "base64url").toString("utf8");
}

function headerValue(
  headers: ReadonlyArray<{ name: string; value: string }> | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name.toLowerCase() === lower)?.value ?? "";
}

export class GmailTriggerProvider implements AppTriggerProvider {
  private certs: { fetchedAt: number; keys: Map<string, KeyObject> } | undefined;

  constructor(
    private readonly config: GmailTriggerConfig,
    private readonly options: {
      fetch?: typeof fetch;
      now?: () => number;
    } = {},
  ) {}

  private get http(): typeof fetch {
    return this.options.fetch ?? fetch;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  describe() {
    return {
      id: "gmail",
      name: "Gmail",
      contractVersion: "1.0.0",
      adapterVersion: "0.1.0",
      capabilities: {
        oauth: true,
        renewable: true,
        apps: ["gmail"] as const,
      },
    };
  }

  listTriggers() {
    return [
      {
        app: "gmail",
        event: "message.received",
        label: "New email in inbox",
        fields: ["from", "to", "subject", "labels"] as const,
      },
    ];
  }

  buildOAuthUrl(input: { state: string; redirectUri: string }): string {
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: input.redirectUri,
      response_type: "code",
      scope: GMAIL_SCOPES,
      access_type: "offline",
      prompt: "consent",
      state: input.state,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async exchangeOAuthCode(input: {
    code: string;
    redirectUri: string;
  }): Promise<AppTriggerOAuthExchangeResult> {
    const body = new URLSearchParams({
      code: input.code,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      redirect_uri: input.redirectUri,
      grant_type: "authorization_code",
    });
    const tokenRes = await this.http(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!tokenRes.ok) {
      await tokenRes.body?.cancel();
      throw new Error(`Gmail OAuth token exchange failed (${tokenRes.status})`);
    }
    const token = tokenResponseSchema.parse(await tokenRes.json());
    if (!token.refresh_token) {
      throw new Error("Gmail OAuth did not return a refresh token; retry consent.");
    }
    const userRes = await this.http(GOOGLE_USERINFO_URL, {
      headers: { authorization: `Bearer ${token.access_token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!userRes.ok) {
      await userRes.body?.cancel();
      throw new Error(`Gmail userinfo request failed (${userRes.status})`);
    }
    const userInfo = userInfoSchema.parse(await userRes.json());
    const email = userInfo.email.toLowerCase();
    return {
      externalAccountId: email,
      label: email,
      credentials: { refreshToken: token.refresh_token },
    };
  }

  async subscribe(input: AppTriggerSubscribeInput): Promise<AppTriggerSubscriptionResult> {
    return this.startWatch(input.externalAccountId, input.credentials);
  }

  async renew(input: AppTriggerRenewInput): Promise<AppTriggerSubscriptionResult> {
    return this.startWatch(input.externalAccountId, input.credentials);
  }

  async unsubscribe(input: AppTriggerUnsubscribeInput): Promise<void> {
    const accessToken = await this.refreshAccessToken(input.credentials);
    const response = await this.http(`${GMAIL_API_BASE}/stop`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    await response.body?.cancel();
    if (!response.ok && response.status !== 404 && response.status !== 401) {
      throw new Error(`Gmail watch stop failed (${response.status})`);
    }
  }

  async verifyAndParseWebhook(input: {
    rawBody: string;
    headers: Headers;
    loadAccounts(externalAccountId: string): Promise<
      Array<{
        accountId: string;
        spaceId: string;
        userId: string;
        externalAccountId: string;
        credentials: Record<string, unknown>;
        cursor: string | null;
      }>
    >;
  }): Promise<AppTriggerWebhookOutcome> {
    const bearer = input.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (!bearer || !(await this.authenticPush(bearer))) {
      return { kind: "unauthorized" };
    }
    const push = pubsubPushSchema.safeParse(parseJson(input.rawBody));
    if (!push.success) return { kind: "ignored" };
    const decoded = gmailNotificationSchema.safeParse(
      parseJson(Buffer.from(push.data.message.data, "base64").toString("utf8")),
    );
    if (!decoded.success) return { kind: "ignored" };

    const email = decoded.data.emailAddress.toLowerCase();
    const incomingHistoryId = decoded.data.historyId;
    const accounts = await input.loadAccounts(email);
    if (accounts.length === 0) return { kind: "ignored" };

    const events: NormalizedAppTriggerEvent[] = [];
    const cursorUpdates: Array<{ accountId: string; cursor: string }> = [];

    for (const account of accounts) {
      if (!account.cursor) {
        cursorUpdates.push({ accountId: account.accountId, cursor: incomingHistoryId });
        continue;
      }
      const accessToken = await this.refreshAccessToken(account.credentials);
      const seenIds = new Set<string>();
      let processedCursor = account.cursor;
      let hitCap = false;
      let pageToken: string | undefined;
      let latestHistoryId: string | undefined;
      let expired = false;

      do {
        const historyUrl = new URL(`${GMAIL_API_BASE}/history`);
        historyUrl.searchParams.set("startHistoryId", account.cursor);
        historyUrl.searchParams.set("historyTypes", "messageAdded");
        historyUrl.searchParams.set("labelId", "INBOX");
        if (pageToken) historyUrl.searchParams.set("pageToken", pageToken);
        const historyRes = await this.http(historyUrl.toString(), {
          headers: { authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (historyRes.status === 404) {
          await historyRes.body?.cancel();
          expired = true;
          break;
        }
        if (!historyRes.ok) {
          await historyRes.body?.cancel();
          throw new Error(`Gmail history.list failed (${historyRes.status})`);
        }
        const history = historyListSchema.parse(await historyRes.json());
        latestHistoryId = history.historyId ?? latestHistoryId;

        for (const entry of history.history ?? []) {
          for (const added of entry.messagesAdded ?? []) {
            const msg = added.message;
            if (seenIds.has(msg.id)) continue;
            if (msg.labelIds && !msg.labelIds.includes("INBOX")) continue;
            if (seenIds.size >= MAX_MESSAGES_PER_PUSH) {
              hitCap = true;
              break;
            }
            seenIds.add(msg.id);
            const meta = await this.fetchMessageMetadata(accessToken, msg.id);
            if (!meta) continue;
            const headers = meta.payload?.headers;
            const from = headerValue(headers, "From");
            const to = headerValue(headers, "To");
            const subject = headerValue(headers, "Subject");
            const date = headerValue(headers, "Date");
            const messageIdHeader = headerValue(headers, "Message-ID");
            const labels = meta.labelIds ?? [];
            const snippet = meta.snippet ?? "";
            events.push({
              provider: "gmail",
              app: "gmail",
              event: "message.received",
              accountId: account.accountId,
              spaceId: account.spaceId,
              userId: account.userId,
              idempotencyKey: `gmail:${account.accountId}:${meta.id}`,
              fields: {
                from,
                to,
                subject,
                labels,
              },
              payload: {
                id: meta.id,
                threadId: meta.threadId ?? null,
                messageId: messageIdHeader || null,
                from,
                to,
                subject,
                date,
                labels,
                snippet,
              },
              summaryText: [
                `From: ${from}`,
                to ? `To: ${to}` : "",
                `Subject: ${subject}`,
                snippet ? `Snippet: ${snippet}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            });
          }
          if (hitCap) break;
          processedCursor = entry.id;
        }
        pageToken = hitCap ? undefined : history.nextPageToken;
      } while (pageToken);

      if (expired) {
        // History expired; reset cursor to incoming historyId without replaying the whole inbox.
        cursorUpdates.push({ accountId: account.accountId, cursor: incomingHistoryId });
        continue;
      }

      // Only advance to incomingHistoryId when every page fit under MAX_MESSAGES_PER_PUSH.
      const nextCursor = hitCap ? processedCursor : (latestHistoryId ?? incomingHistoryId);
      cursorUpdates.push({ accountId: account.accountId, cursor: nextCursor });
    }

    return { kind: "events", events, cursorUpdates };
  }

  private async startWatch(
    externalAccountId: string,
    credentials: Record<string, unknown>,
  ): Promise<AppTriggerSubscriptionResult> {
    const accessToken = await this.refreshAccessToken(credentials);
    const response = await this.http(`${GMAIL_API_BASE}/watch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        topicName: this.config.pubsubTopic,
        labelIds: ["INBOX"],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Gmail watch failed (${response.status})`);
    }
    const watched = watchResponseSchema.parse(await response.json());
    return {
      externalId: externalAccountId.toLowerCase(),
      cursor: watched.historyId,
      expiresAt: watched.expiration,
    };
  }

  private async fetchMessageMetadata(accessToken: string, messageId: string) {
    const url = new URL(`${GMAIL_API_BASE}/messages/${encodeURIComponent(messageId)}`);
    url.searchParams.set("format", "metadata");
    for (const h of ["From", "To", "Subject", "Date", "Message-ID"]) {
      url.searchParams.append("metadataHeaders", h);
    }
    const response = await this.http(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Gmail messages.get failed (${response.status})`);
    }
    return messageMetadataSchema.parse(await response.json());
  }

  private async refreshAccessToken(credentials: Record<string, unknown>): Promise<string> {
    const refreshToken =
      typeof credentials.refreshToken === "string" ? credentials.refreshToken.trim() : "";
    if (!refreshToken) throw new Error("Gmail credentials missing refreshToken");
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
    const response = await this.http(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Gmail token refresh failed (${response.status})`);
    }
    return tokenResponseSchema.parse(await response.json()).access_token;
  }

  private async authenticPush(jwt: string): Promise<boolean> {
    const [header, payload, signature, ...rest] = jwt.split(".");
    if (!header || !payload || !signature || rest.length) return false;
    const parsedHeader = z
      .object({ alg: z.literal("RS256"), kid: z.string() })
      .safeParse(parseJson(base64UrlText(header)));
    if (!parsedHeader.success) return false;
    const key = await this.signingKey(parsedHeader.data.kid);
    if (
      !key ||
      !verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${payload}`),
        key,
        Buffer.from(signature, "base64url"),
      )
    ) {
      return false;
    }
    const claims = pushClaimsSchema.safeParse(parseJson(base64UrlText(payload)));
    if (!claims.success) return false;
    const now = this.now();
    if (!PUSH_ISSUERS.has(claims.data.iss)) return false;
    if (claims.data.aud !== this.config.pushAudience) return false;
    if (claims.data.email !== this.config.pushServiceAccount || !claims.data.email_verified) {
      return false;
    }
    return (
      claims.data.exp * 1000 > now - CLOCK_SKEW_MS && claims.data.iat * 1000 < now + CLOCK_SKEW_MS
    );
  }

  private async signingKey(kid: string): Promise<KeyObject | undefined> {
    const now = this.now();
    const cached = this.certs?.keys.get(kid);
    if (cached && this.certs && now - this.certs.fetchedAt < CERTS_TTL_MS) return cached;
    if (this.certs && now - this.certs.fetchedAt < CERTS_REFETCH_MS) return cached;
    const response = await this.http(GOOGLE_CERTS_URL, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`Google signing keys could not be read: ${response.status}`);
    }
    const { keys } = certsSchema.parse(await response.json());
    this.certs = {
      fetchedAt: now,
      keys: new Map(keys.map((jwk) => [jwk.kid, createPublicKey({ key: jwk, format: "jwk" })])),
    };
    return this.certs.keys.get(kid);
  }
}
