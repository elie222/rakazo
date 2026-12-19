// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { holdSsoAutoStart, releaseSsoAutoStart, ssoAutoStartAllowed } from "./sso-auto-start";

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
});

it("is released by a session created after the hold", () => {
  vi.useFakeTimers({ now: new Date("2026-11-24T10:00:00Z") });
  expect(holdSsoAutoStart()).toBe(true);
  expect(ssoAutoStartAllowed()).toBe(false);
  releaseSsoAutoStart(new Date("2026-11-24T10:00:30Z"));
  expect(ssoAutoStartAllowed()).toBe(true);
});

it("stays held for a tab still on the session being signed out", () => {
  vi.useFakeTimers({ now: new Date("2026-11-24T10:00:00Z") });
  holdSsoAutoStart();
  releaseSsoAutoStart(new Date("2026-11-24T08:00:00Z"));
  expect(ssoAutoStartAllowed()).toBe(false);
});

it("holds in a browser that comes back from signing out at the provider", () => {
  window.history.replaceState(null, "", "/sign-in?signed-out=1");
  try {
    expect(ssoAutoStartAllowed()).toBe(false);
  } finally {
    window.history.replaceState(null, "", "/sign-in");
  }
  // Later visits without the mark stay held too, until a new session releases it.
  expect(ssoAutoStartAllowed()).toBe(false);
});
