vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => null,
  requireNativeModule: () => null,
}));
vi.mock("../notifications/live-notifications.js", () => ({
  resumeLiveNotifications: vi.fn(async () => undefined),
  stopLiveNotifications: vi.fn(async () => undefined),
}));
vi.mock("../settings/ai-consent", () => ({ promptAiConsent: vi.fn() }));

import * as SecureStore from "expo-secure-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentApiBase } from "../api/api.js";
import { resetApiBase } from "../api/api-server.js";
import { clearSessionToken, loadSessionToken } from "../api/session.js";
import { pairWithDesktopServer } from "./phone-pairing.js";

const VALID_CODE = "b".repeat(43);

describe("mobile phone pairing", () => {
  const store = new Map<string, string>();

  beforeEach(async () => {
    store.clear();
    vi.mocked(SecureStore.getItemAsync).mockImplementation(async (key) => store.get(key) ?? null);
    vi.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
      store.set(key, value);
    });
    vi.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
      store.delete(key);
    });
    await clearSessionToken();
    await resetApiBase();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("probes, exchanges the pairing code, switches server, and stores the signed bearer session", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, init });
      if (url.endsWith("/rpc/health")) {
        return new Response(JSON.stringify({ json: { ok: true, version: "1.0.0" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/api/auth/phone-pairing/exchange")) {
        return new Response(
          JSON.stringify({ user: { id: "user-1", email: "owner@example.test", name: "Owner" } }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "set-auth-token": "signed-bearer-token.sig",
            },
          },
        );
      }
      return new Response("not found", { status: 404 });
    };

    vi.stubGlobal("fetch", fetchImpl);
    const result = await pairWithDesktopServer({
      server: "http://192.168.1.25:45173",
      code: VALID_CODE,
      deviceName: "iPhone",
    });

    expect(result).toEqual({ server: "http://192.168.1.25:45173" });
    expect(currentApiBase()).toBe("http://192.168.1.25:45173");
    expect(await loadSessionToken()).toBe("signed-bearer-token.sig");

    const exchange = requests.find((r) => r.url.endsWith("/api/auth/phone-pairing/exchange"));
    expect(exchange?.init?.method).toBe("POST");
    expect(exchange?.init?.credentials).toBe("omit");
    expect(exchange?.init?.redirect).toBe("error");
    expect(exchange?.init?.headers).toMatchObject({ origin: "rakazo://" });
    expect(JSON.parse(String(exchange?.init?.body))).toEqual({
      code: VALID_CODE,
      deviceName: "iPhone",
    });
  });

  it("rejects public plain HTTP and invalid codes before making any network request", async () => {
    const fetchImpl = vi.fn();
    vi.stubGlobal("fetch", fetchImpl);
    await expect(
      pairWithDesktopServer({
        server: "http://example.com",
        code: VALID_CODE,
      }),
    ).rejects.toThrow(/https:\/\//i);

    await expect(
      pairWithDesktopServer({
        server: "https://mac-mini.tail1234.ts.net",
        code: "short",
      }),
    ).rejects.toThrow(/invalid/i);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("leaves the current server and session untouched when exchange rejects a replayed code", async () => {
    const beforeBase = currentApiBase();
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/rpc/health")) {
        return new Response(JSON.stringify({ json: { ok: true, version: "1.0.0" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          code: "INVALID_PAIRING_CODE",
          message: "This pairing code is invalid or has expired.",
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    };

    vi.stubGlobal("fetch", fetchImpl);
    await expect(
      pairWithDesktopServer({
        server: "https://mac-mini.tail1234.ts.net",
        code: VALID_CODE,
      }),
    ).rejects.toThrow(/invalid|expired/i);

    expect(currentApiBase()).toBe(beforeBase);
    expect(await loadSessionToken()).toBe("");
  });
});
