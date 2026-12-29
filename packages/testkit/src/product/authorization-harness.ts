import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComposioConnector, FakeComposioClient, PrismaPushTokenStore } from "@rakazo/adapters";
import type { createApp } from "@rakazo/api/app";
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { BotIntroHarness } from "../discard-bot-intro.js";
import { discardBotIntroFromCreate } from "../discard-bot-intro.js";
import { fastTestPasswordHasher } from "../fast-password-hasher.js";
import { sessionCookieHeader } from "../index.js";
import { asSystem } from "../system-db.js";

export type App = {
  request: (input: string, init?: RequestInit) => Response | Promise<Response>;
};

export type AppHandles = Awaited<ReturnType<typeof createApp>>;

export interface Actor {
  userId: string;
  spaceId: string;
  isDeploymentOwner: boolean;
}

export interface ModelRoleSettings {
  primary: { provider: string; modelId: string; credentialId?: string } | null;
}

export interface ModelCredential {
  headerNames?: string[];
  id: string;
  provider: string;
  label: string;
  hasKey: boolean;
  isDefault: boolean;
}

export interface Bot {
  id: string;
  name: string;
  fallbackModel?: object | null;
}

type AuthorizationHandles = {
  handles: AppHandles;
  app: App;
  db: AppHandles["prisma"];
  pushTokens: PrismaPushTokenStore;
};

const hasDb = process.env.VERIFY_DATABASE === "1" && Boolean(process.env.DATABASE_URL);
export const describeAuthorization = hasDb ? describe : describe.skip;

export function useAuthorizationHarness(onReady: (handles: AuthorizationHandles) => void) {
  let handles: AppHandles;
  let pushTokens: PrismaPushTokenStore;
  let botIntroHarness: BotIntroHarness | undefined;
  let dataDir = "";
  const encryptionKey = "offline-authorization-encryption-key";
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "rakazo-authz-"));
    const { createApp } = await import("@rakazo/api/app");
    handles = await createApp({
      databaseUrl: process.env.DATABASE_URL!,
      encryptionKey,
      dataDir,
      sandboxProvider: "fake",
      passwordHasher: fastTestPasswordHasher,
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      composio: new ComposioConnector({ client: new FakeComposioClient() }),
    });
    pushTokens = new PrismaPushTokenStore(handles.prisma, encryptionKey);
    botIntroHarness = handles;
    onReady({
      handles,
      app: handles.app,
      db: asSystem(handles.prisma),
      pushTokens,
    });
  });

  afterAll(async () => {
    try {
      await handles?.stop();
    } finally {
      if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    }
  });

  const loadPushToken = async (userId: string) => (await pushTokens.list(userId))[0]?.token;

  async function rpc<T>(
    app: App,
    cookie: string,
    procedure: string,
    body: unknown = {},
    spaceId?: string,
  ): Promise<T> {
    const response = await raw(app, cookie, procedure, body, spaceId);
    const text = await response.text();
    const payload = JSON.parse(text) as { json?: T; error?: { message?: string } };
    if (response.status >= 400 || payload.error) {
      throw new Error(`${procedure} ${response.status}: ${payload.error?.message ?? text}`);
    }
    return discardBotIntroFromCreate(botIntroHarness, cookie, procedure, payload.json as T);
  }

  return { stamp, rpc, loadPushToken };
}

export function botInput(name: string) {
  return {
    name,
    title: "",
    description: "",
    instructions: "",
    notifyOnFinish: false,
  };
}

export function routineInput(botId: string) {
  return {
    botId,
    name: "Owner Routine",
    prompt: "owner-only prompt",
    crons: ["0 9 * * 1"],
    timezone: "UTC",
    notify: false,
    active: false,
  };
}

export async function signup(app: App, email: string, name: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:5173" },
    body: JSON.stringify({ email, password: "password12", name }),
  });
  if (response.status >= 400) {
    throw new Error(`signup failed ${response.status}: ${await response.text()}`);
  }
  return sessionCookieHeader(response);
}

export async function phoneSession(app: App, email: string) {
  const response = await app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "rakazo://" },
    body: JSON.stringify({ email, password: "password12", name: "Phone" }),
  });
  const { token, user } = (await response.json()) as { token: string; user: { id: string } };
  const cookie = sessionCookieHeader(response);
  const headers = { origin: "rakazo://", authorization: `Bearer ${token}` };
  const me = async () =>
    (
      await app.request("/rpc/me", {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ json: {} }),
      })
    ).status;
  const setAuthToken = response.headers.get("set-auth-token") ?? "";
  return { headers, me, cookie, userId: user.id, token, setAuthToken };
}

export async function raw(
  app: App,
  cookie: string,
  procedure: string,
  body: unknown = {},
  spaceId?: string,
) {
  return app.request(`/rpc/${procedure}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...(spaceId ? { "x-rakazo-space-id": spaceId } : {}),
      origin: "http://127.0.0.1:5173",
    },
    body: JSON.stringify({ json: body ?? {} }),
  });
}

export async function expectDenied(
  app: App,
  cookie: string,
  procedure: string,
  body: unknown,
  spaceId?: string,
) {
  const response = await raw(app, cookie, procedure, body, spaceId);
  if (procedure === "threads/subscribe" && response.status === 200) {
    // Streaming transports commit the HTTP 200 before advancing the async iterator. The
    // ownership error is therefore encoded in the iterator response instead of the status.
    expect(await response.text(), procedure).toMatch(/error|forbidden|not.found|unauthorized/i);
    return;
  }
  expect(response.status, procedure).toBeGreaterThanOrEqual(400);
}
