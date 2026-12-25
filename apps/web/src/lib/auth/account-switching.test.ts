import type { SwitchableAccount } from "@rakazo/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addAccount, fetchSwitchableAccounts, switchAccount } from "./account-switching";

function makeResponse(status: number) {
  const cancel = vi.fn(async () => undefined);
  const response = new Response(null, { status });
  Object.defineProperty(response, "body", {
    value: { cancel },
    configurable: true,
  });
  return { response, cancel };
}

describe("account-switching response body cancellation", () => {
  const assign = vi.fn();
  const reload = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("window", {
      location: { assign, reload },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal("sessionStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    assign.mockReset();
    reload.mockReset();
  });

  it("cancels response.body when fetchSwitchableAccounts receives a non-ok response", async () => {
    const { response, cancel } = makeResponse(503);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    await expect(fetchSwitchableAccounts()).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels response.body in switchAccount", async () => {
    const { response, cancel } = makeResponse(204);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    const account: SwitchableAccount = {
      id: "user-2",
      name: "Other User",
      email: "other@example.com",
      image: null,
    };
    await switchAccount(account, "user-1");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith("/app");
  });

  it("cancels kept.body in addAccount / openSignIn", async () => {
    const { response, cancel } = makeResponse(204);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );

    await addAccount("user-1");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith("/sign-in");
  });
});
