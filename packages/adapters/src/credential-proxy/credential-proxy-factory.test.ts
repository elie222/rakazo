import { describe, expect, it } from "vitest";
import { createCredentialProxyProvider } from "./credential-proxy-factory.js";

describe("createCredentialProxyProvider", () => {
  it("stays absent until a provider is chosen", () => {
    expect(createCredentialProxyProvider({})).toBeUndefined();
    expect(
      createCredentialProxyProvider({ CREDENTIAL_PROXY_PROVIDER: "disabled" }),
    ).toBeUndefined();
  });

  it("refuses an unknown provider", () => {
    expect(() => createCredentialProxyProvider({ CREDENTIAL_PROXY_PROVIDER: "other" })).toThrow(
      /Unknown credential proxy provider/,
    );
  });

  it("takes an HTTPS base URL, and the provider's own default when none is set", () => {
    expect(
      createCredentialProxyProvider({
        CREDENTIAL_PROXY_PROVIDER: "onecli",
        CREDENTIAL_PROXY_BASE_URL: "https://onecli.example.com",
      })?.id,
    ).toBe("onecli");
    expect(createCredentialProxyProvider({ CREDENTIAL_PROXY_PROVIDER: "onecli" })?.id).toBe(
      "onecli",
    );
  });

  it("allows a plaintext loopback base URL, where a local proxy runs", () => {
    for (const host of ["127.0.0.1:8787", "localhost:8787", "[::1]:8787"]) {
      expect(
        createCredentialProxyProvider({
          CREDENTIAL_PROXY_PROVIDER: "onecli",
          CREDENTIAL_PROXY_BASE_URL: `http://${host}`,
        })?.id,
      ).toBe("onecli");
    }
  });

  it("refuses a plaintext base URL that is not loopback", () => {
    expect(() =>
      createCredentialProxyProvider({
        CREDENTIAL_PROXY_PROVIDER: "onecli",
        CREDENTIAL_PROXY_BASE_URL: "http://onecli.internal:8787",
      }),
    ).toThrow(/requires HTTPS or CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP=true/);
  });

  it("lets an operator opt into plaintext explicitly", () => {
    expect(
      createCredentialProxyProvider({
        CREDENTIAL_PROXY_PROVIDER: "onecli",
        CREDENTIAL_PROXY_BASE_URL: "http://onecli.internal:8787",
        CREDENTIAL_PROXY_ALLOW_INSECURE_HTTP: "true",
      })?.id,
    ).toBe("onecli");
  });

  it("refuses a base URL that is not one", () => {
    for (const baseUrl of ["onecli.example.com", "ftp://onecli.example.com"]) {
      expect(() =>
        createCredentialProxyProvider({
          CREDENTIAL_PROXY_PROVIDER: "onecli",
          CREDENTIAL_PROXY_BASE_URL: baseUrl,
        }),
      ).toThrow(/Invalid CREDENTIAL_PROXY_BASE_URL/);
    }
  });
});
