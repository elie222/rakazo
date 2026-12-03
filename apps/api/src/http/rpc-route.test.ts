import { describe, expect, it } from "vitest";
import { crossSiteCookieRequest, nativeDeviceRequest } from "./rpc-route.js";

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

describe("nativeDeviceRequest", () => {
  it("takes the desktop page's marker on a cookie request but never on another bearer client", () => {
    const marker = { "x-rakazo-native-device": "1" };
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
