import type { CredentialProxyProvider, CredentialProxySignUp } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";
import { credentialProxyTools } from "./credential-proxy-tools.js";

function setup() {
  const cancelled = new AbortController();
  const signUp = vi.fn<CredentialProxyProvider["signUp"]>(() =>
    Promise.reject(new Error("unused")),
  );
  const proxy: CredentialProxyProvider = {
    id: "fake",
    displayName: "Fake Proxy",
    credentialName: "fake-proxy-credential",
    session: () => Promise.reject(new Error("unused")),
    signUp,
  };
  const ctx = {
    providers: { credentialProxy: proxy },
    tools: { offered: [{ name: CONNECT_CREDENTIAL_PROXY }] },
    // A routine shows no chat text, so a wait needs no link and code shown first.
    run: { trigger: "routine" },
    bot: { name: "Researcher" },
    // A vault with nothing saved under the proxy's name: a call starts a sign-up.
    deps: {
      prisma: {
        spaceSettingOverride: { findUnique: async () => null },
        vaultCredential: { findFirst: async () => null, findMany: async () => [] },
      },
    },
    context: { signal: cancelled.signal },
    state: { reply: { narrationSoFar: "" } },
  } as unknown as RunContext;
  const call = (executionId: string) =>
    ({
      name: CONNECT_CREDENTIAL_PROXY,
      executionId,
      finish: async (result: unknown) => result,
    }) as unknown as ToolCall;
  return { ctx, signUp, call, cancel: () => cancelled.abort() };
}

describe("connect_credential_proxy", () => {
  const tool = credentialProxyTools[CONNECT_CREDENTIAL_PROXY];

  it("cancels an in-flight sign-up start and queued calls at once without saving a late answer", async () => {
    const { ctx, signUp, call, cancel } = setup();
    const request = deferred<CredentialProxySignUp>();
    signUp.mockImplementation(() => request.promise);
    const first = tool?.(ctx, call("connect-1"));
    const second = tool?.(ctx, call("connect-2"));
    await vi.waitFor(() => expect(signUp).toHaveBeenCalled());
    cancel();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    request.resolve({} as CredentialProxySignUp);
    await Promise.resolve();
    expect(ctx.state.credentialProxy?.signUp).toBeUndefined();
    expect(signUp).toHaveBeenCalledTimes(1);
  });
});
