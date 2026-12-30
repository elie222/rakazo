import { describe, expect, it } from "vitest";
import { evaluateLocalAuthDisabled } from "./local-auth-guard.js";

describe("evaluateLocalAuthDisabled", () => {
  it("is off by default and allows explicit loopback development", () => {
    expect(evaluateLocalAuthDisabled({})).toEqual({
      enabled: false,
      reason: "AUTH_DISABLED is not enabled.",
    });
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "true",
        NODE_ENV: "development",
        HOST: "127.0.0.1",
        BETTER_AUTH_URL: "http://localhost:3000",
      }),
    ).toEqual({ enabled: true });
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "1",
        HOST: "::1",
      }),
    ).toEqual({ enabled: true });
  });

  it("fails closed in production, on non-loopback hosts, or with non-loopback URLs", () => {
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "true",
        NODE_ENV: "production",
        HOST: "127.0.0.1",
      }).enabled,
    ).toBe(false);
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "true",
        HOST: "0.0.0.0",
      }).enabled,
    ).toBe(false);
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "true",
        PUBLIC_APP_URL: "https://rakazo.example.com",
      }).enabled,
    ).toBe(false);
    expect(
      evaluateLocalAuthDisabled({
        AUTH_DISABLED: "true",
        BETTER_AUTH_URL: "not-a-url",
      }).enabled,
    ).toBe(false);
  });
});
