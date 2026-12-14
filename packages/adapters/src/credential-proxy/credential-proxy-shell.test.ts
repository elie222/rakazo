import type {
  CommandRequest,
  ComputerRef,
  CredentialProxyProvider,
  ProcessEvent,
} from "@rakazo/adapter-kit";
import { CredentialProxyRefused } from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { credentialProxyEnvironment } from "./credential-proxy-shell.js";

const CREDENTIAL = "fake-agent-credential";
const PROXY_ENV = { HTTPS_PROXY: "https://x:fake@gateway.example.test:443" };

function setup(answers: { session?: () => Promise<void>; setupExit?: number } = {}) {
  const session = vi.fn(async () => {
    await answers.session?.();
    return { env: PROXY_ENV, setupCommand: "fake-setup" };
  });
  const proxy: CredentialProxyProvider = {
    id: "fake",
    displayName: "Fake Proxy",
    credentialName: "fake-proxy-credential",
    session,
    signUp: () => Promise.reject(new Error("unused")),
  };
  const setups: CommandRequest[] = [];
  const ctx = {
    providers: { credentialProxy: proxy },
    secrets: [],
    state: { reply: { pendingProgress: "", redactor: { finish: () => "" } } },
    context: { signal: new AbortController().signal },
    deps: {
      sandbox: {
        async *execute(_computer: ComputerRef, request: CommandRequest) {
          setups.push(request);
          yield { type: "exit", code: answers.setupExit ?? 0 } satisfies ProcessEvent;
        },
      },
    },
  } as unknown as RunContext;
  return { ctx, session, setups };
}

const computer = (id: string) => ({ id }) as ComputerRef;
const withCredential = { OTHER: "kept", FAKE_PROXY_CREDENTIAL: CREDENTIAL };

describe("shell commands through the credential proxy", () => {
  it("adds the proxy's environment, opening one session and setting each computer up once", async () => {
    const { ctx, session, setups } = setup();
    const runs = await Promise.all([
      credentialProxyEnvironment(ctx, computer("a"), withCredential),
      credentialProxyEnvironment(ctx, computer("a"), withCredential),
      credentialProxyEnvironment(ctx, computer("b"), withCredential),
    ]);
    for (const run of runs) expect(run).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    expect(session).toHaveBeenCalledOnce();
    // What a verbose client prints as its Proxy-Authorization header is hidden like the credential.
    expect(ctx.secrets).toEqual([Buffer.from("x:fake").toString("base64")]);
    expect(setups).toEqual([
      expect.objectContaining({ argv: ["sh", "-c", "fake-setup"], env: PROXY_ENV }),
      expect.objectContaining({ argv: ["sh", "-c", "fake-setup"], env: PROXY_ENV }),
    ]);
  });

  it("leaves a command without the credential as it was", async () => {
    const { ctx, session } = setup();
    expect(await credentialProxyEnvironment(ctx, computer("a"), { OTHER: "kept" })).toEqual({
      env: { OTHER: "kept" },
    });
    expect(session).not.toHaveBeenCalled();
  });

  it("runs a command without the proxy, saying why, and tries again on the next", async () => {
    let failure: Error | undefined = new CredentialProxyRefused();
    const { ctx, session } = setup({
      session: async () => {
        if (failure) throw failure;
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(await run()).toEqual({
      env: withCredential,
      notice: expect.stringContaining("Fake Proxy refused the saved fake-proxy-credential"),
    });
    failure = new Error("offline");
    expect((await run()).notice).toContain("Fake Proxy could not be reached");
    failure = undefined;
    expect(await run()).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    expect(session).toHaveBeenCalledTimes(3);
  });

  it("says so when the computer could not be set up, without trying again in the attempt", async () => {
    const { ctx, setups } = setup({ setupExit: 1 });
    expect((await credentialProxyEnvironment(ctx, computer("a"), withCredential)).notice).toContain(
      "could not be set up on this computer",
    );
    expect((await credentialProxyEnvironment(ctx, computer("a"), withCredential)).notice).toContain(
      "could not be set up on this computer",
    );
    expect(setups).toHaveLength(1);
  });
});
