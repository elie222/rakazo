import { router } from "expo-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  explicitSignInRoute,
  initialAuthMode,
  pairedSessionStack,
  replaceWithSignIn,
} from "./auth-routing.js";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("mobile authentication routing", () => {
  it("leaves only the inbox and any pending share after pairing", () => {
    expect(pairedSessionStack(false)).toEqual({ index: 0, routes: [{ name: "index" }] });
    expect(pairedSessionStack(true)).toEqual({
      index: 1,
      routes: [{ name: "index" }, { name: "share" }],
    });
  });

  it("defaults ordinary logged-out visitors to sign-up", () => {
    expect(initialAuthMode()).toBe("up");
  });

  it("honors the explicit sign-in route used after logout", () => {
    expect(explicitSignInRoute).toEqual({ pathname: "/sign-in", params: { mode: "in" } });
    expect(initialAuthMode(explicitSignInRoute.params.mode)).toBe("in");
  });

  it("returns to the root stack before replacing it with sign-in", () => {
    replaceWithSignIn();

    expect(router.dismissTo).toHaveBeenCalledWith("/");
    expect(router.replace).toHaveBeenCalledWith(explicitSignInRoute);
    expect(vi.mocked(router.dismissTo).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(router.replace).mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("keeps the plain sign-in route used after deleting the account", () => {
    replaceWithSignIn("/sign-in");

    expect(router.replace).toHaveBeenCalledWith("/sign-in");
  });
});
