import type { CredentialProxyProvider, CredentialProxySignUp } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { CREDENTIAL_PROXY_WAIT_ENDED } from "./credential-proxy.prompt.js";
import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";
import { credentialProxySignUpHeld, credentialProxyTools } from "./credential-proxy-tools.js";

function setup() {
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
    state: {},
  } as unknown as RunContext;
  const call = (executionId: string) =>
    ({
      name: CONNECT_CREDENTIAL_PROXY,
      executionId,
      finish: async (result: unknown) => result,
    }) as unknown as ToolCall;
  return { ctx, signUp, call };
}

describe("connect_credential_proxy", () => {
  it("lets a call through to wait on a started sign-up, and never lets it start another", async () => {
    const { ctx, signUp, call } = setup();
    const pending = { request: {} as CredentialProxySignUp };
    ctx.state.credentialProxy = {
      sessions: new Map(),
      setUp: new Map(),
      waits: new Set(),
      signUp: pending,
    };
    expect(await credentialProxySignUpHeld(ctx, call("wait-1"))).toBe(false);
    // Another call's wait ended that sign-up before this one ran.
    ctx.state.credentialProxy.signUp = undefined;
    const tool = credentialProxyTools[CONNECT_CREDENTIAL_PROXY];
    expect(await tool?.(ctx, call("wait-1"))).toEqual({ error: CREDENTIAL_PROXY_WAIT_ENDED });
    expect(signUp).not.toHaveBeenCalled();
  });
});
