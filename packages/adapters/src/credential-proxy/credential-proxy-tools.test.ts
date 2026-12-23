import type { CredentialProxyProvider, CredentialProxySignUp } from "@rakazo/adapter-kit";
import { CredentialProxySignUpEnded } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import type { CredentialProxySignUpState, RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import {
  CREDENTIAL_PROXY_WAIT_ENDED,
  credentialProxySignUpEnded,
} from "./credential-proxy.prompt.js";
import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";
import { credentialProxySignUpHeld, credentialProxyTools } from "./credential-proxy-tools.js";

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
  const pending = (): CredentialProxySignUpState => ({
    request: {} as CredentialProxySignUp,
    name: "fake-proxy-credential",
  });
  const withSignUp = (ctx: RunContext, signUp: CredentialProxySignUpState | undefined) => {
    ctx.state.credentialProxy = {
      sessions: new Map(),
      setUp: new Map(),
      connecting: Promise.resolve(),
      waits: new Map(),
      signUp,
    };
    return ctx.state.credentialProxy;
  };

  it("lets a call through to wait on a started sign-up, and never lets it start another", async () => {
    const { ctx, signUp, call } = setup();
    const state = withSignUp(ctx, pending());
    expect(await credentialProxySignUpHeld(ctx, call("wait-1"))).toBe(false);
    // That sign-up ended, and another call even started a new one, before this one ran.
    state.signUp = pending();
    expect(await tool?.(ctx, call("wait-1"))).toEqual({ error: CREDENTIAL_PROXY_WAIT_ENDED });
    expect(signUp).not.toHaveBeenCalled();
  });

  it("answers a wait whose sign-up another call finished with what that came to", async () => {
    const { ctx, call } = setup();
    const first = pending();
    const state = withSignUp(ctx, first);
    expect(await credentialProxySignUpHeld(ctx, call("wait-2"))).toBe(false);
    first.outcome = { connected: true, saved: "fake-proxy-credential" };
    state.signUp = undefined;
    expect(await tool?.(ctx, call("wait-2"))).toEqual(first.outcome);
  });

  it("runs parallel calls one at a time, so they wait on one sign-up once", async () => {
    const { ctx, call } = setup();
    const approval = deferred<Awaited<ReturnType<CredentialProxySignUp["wait"]>>>();
    const wait = vi.fn<CredentialProxySignUp["wait"]>(() => approval.promise);
    withSignUp(ctx, {
      request: { wait } as unknown as CredentialProxySignUp,
      name: "fake-proxy-credential",
    });
    expect(await credentialProxySignUpHeld(ctx, call("wait-3"))).toBe(false);
    expect(await credentialProxySignUpHeld(ctx, call("wait-4"))).toBe(false);
    const answers = Promise.all([tool?.(ctx, call("wait-3")), tool?.(ctx, call("wait-4"))]);
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    approval.reject(new CredentialProxySignUpEnded("denied"));
    const denied = { error: credentialProxySignUpEnded("Fake Proxy", "denied") };
    expect(await answers).toEqual([denied, denied]);
    expect(wait).toHaveBeenCalledTimes(1);
  });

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
