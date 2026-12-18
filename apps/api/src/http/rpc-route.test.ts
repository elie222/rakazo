import { isRetryableError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import {
  crossSiteCookieGet,
  crossSiteCookieRequest,
  nativeDeviceRequest,
  streamStillAuthorized,
} from "./rpc-route.js";

const env = {
  webOrigin: "https://app.example.test",
  apiUrl: "https://api.example.test",
  authUrl: "https://app.example.test",
};

function rpcRequest(headers: Record<string, string>) {
  return new Request("https://api.example.test/rpc/me", { method: "POST", headers });
}

describe("crossSiteCookieRequest", () => {
  it("refuses a cookie request from an untrusted page", () => {
    const request = rpcRequest({ cookie: "session=1", origin: "https://www.example.test" });
    expect(crossSiteCookieRequest(request, env)).toBe(true);
  });

  it("accepts a cookie request from the app or with no origin", () => {
    expect(
      crossSiteCookieRequest(
        rpcRequest({ cookie: "session=1", origin: "https://app.example.test" }),
        env,
      ),
    ).toBe(false);
    expect(crossSiteCookieRequest(rpcRequest({ cookie: "session=1" }), env)).toBe(false);
  });

  it("leaves bearer and cookieless requests to their own checks", () => {
    const origin = "https://www.example.test";
    expect(
      crossSiteCookieRequest(
        rpcRequest({ cookie: "session=1", origin, authorization: "Bearer token" }),
        env,
      ),
    ).toBe(false);
    expect(crossSiteCookieRequest(rpcRequest({ origin }), env)).toBe(false);
  });
});

describe("crossSiteCookieGet", () => {
  const get = (headers: Record<string, string>) =>
    new Request("https://api.example.test/api/export", { headers });

  it("refuses a cookie request that another site started, which carries no Origin", () => {
    for (const site of ["cross-site", "Cross-Site", " same-site "]) {
      expect(
        crossSiteCookieGet(get({ cookie: "session=1", "sec-fetch-site": site }), env),
        site,
      ).toBe(true);
    }
  });

  it("lets the app's own request and one a person started through", () => {
    const app = "https://app.example.test";
    const session = { cookie: "session=1" };
    for (const headers of [
      session,
      { ...session, "sec-fetch-site": "same-origin" },
      { ...session, "sec-fetch-site": "none" },
      { ...session, "sec-fetch-site": "same-site", origin: app },
      { ...session, "sec-fetch-site": "cross-site", origin: app },
      { ...session, authorization: "Bearer token", "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "cross-site" },
    ]) {
      expect(crossSiteCookieGet(get(headers), env), JSON.stringify(headers)).toBe(false);
    }
  });
});

describe("nativeDeviceRequest", () => {
  it("takes the desktop page's marker on a cookie request but never on another bearer client", () => {
    expect(
      nativeDeviceRequest(rpcRequest({ cookie: "session=1", "x-rakazo-native-device": "1" })),
    ).toBe(false);
    const marker = { "sec-rakazo-native-device": "1" };
    expect(nativeDeviceRequest(rpcRequest(marker))).toBe(false);
    expect(nativeDeviceRequest(rpcRequest({ cookie: "session=1", ...marker }))).toBe(true);
    expect(nativeDeviceRequest(rpcRequest({ authorization: "Bearer token", ...marker }))).toBe(
      false,
    );
    expect(
      nativeDeviceRequest(rpcRequest({ authorization: "Bearer token", origin: "rakazo://" })),
    ).toBe(true);
    expect(nativeDeviceRequest(rpcRequest({ cookie: "session=1" }))).toBe(false);
  });
});

describe("streamStillAuthorized", () => {
  const actor = {
    userId: "user-1",
    spaceId: "space-support",
    email: "owner@example.test",
    isDeploymentOwner: false,
  };
  it.each([true, false])(
    "reconnects only the same member when pause changes to %s",
    (spacePaused) => {
      const previous = { actor, spacePaused: !spacePaused };
      expect(streamStillAuthorized(previous, previous, actor.spaceId)).toBe(true);
      expect(streamStillAuthorized(previous, null, "")).toBe(false);
      expect(
        streamStillAuthorized(
          previous,
          { actor: { ...actor, spaceId: "other" }, spacePaused },
          actor.spaceId,
        ),
      ).toBe(false);
      expect(
        streamStillAuthorized(
          previous,
          { actor: { ...actor, userId: "other" }, spacePaused },
          actor.spaceId,
        ),
      ).toBe(false);
      expect(() => streamStillAuthorized(previous, { actor, spacePaused }, "")).toThrow(
        expect.toSatisfy(isRetryableError),
      );
    },
  );

  it("reconnects when the server selects a different unpaused landing Space", () => {
    const previous = { actor, spacePaused: false };
    const current = { actor: { ...actor, spaceId: "other" }, spacePaused: false };
    expect(() => streamStillAuthorized(previous, current, "")).toThrow(
      expect.toSatisfy(isRetryableError),
    );
    expect(streamStillAuthorized(previous, current, actor.spaceId)).toBe(false);
  });
});
