import { spawnSync } from "node:child_process";
import type {
  CommandRequest,
  ComputerRef,
  CredentialProxyProvider,
  ProcessEvent,
} from "@rakazo/adapter-kit";
import { CredentialProxyPaused, CredentialProxyRefused } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { credentialProxyEnvironment, credentialProxySession } from "./credential-proxy-shell.js";

const CREDENTIAL = "fake-agent-credential";
const PROXY_ENV = { HTTPS_PROXY: "https://x:fake@gateway.example.test:443" };

function setup(
  answers: {
    session?: () => Promise<void>;
    setupExit?: number;
    expiresAt?: Date;
    defaultEnv?: Record<string, string>;
    defaultEnvPrefix?: string;
    setupCommand?: string;
    /** Runs the setup in a real shell with this as the computer's own environment. */
    computerEnv?: Record<string, string>;
  } = {},
) {
  const session = vi.fn(async () => {
    await answers.session?.();
    return {
      env: PROXY_ENV,
      defaultEnv: answers.defaultEnv,
      defaultEnvPrefix: answers.defaultEnvPrefix,
      setupCommand: answers.setupCommand ?? "fake-setup",
      expiresAt: answers.expiresAt ?? null,
    };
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
          if (answers.computerEnv) {
            const [shell = "sh", ...args] = request.argv;
            const ran = spawnSync(shell, args, {
              env: { PATH: process.env.PATH, ...answers.computerEnv, ...request.env },
              encoding: "utf8",
            });
            yield { type: "stdout", data: ran.stdout } satisfies ProcessEvent;
            yield { type: "exit", code: ran.status ?? 1 } satisfies ProcessEvent;
            return;
          }
          yield { type: "exit", code: answers.setupExit ?? 0 } satisfies ProcessEvent;
        },
      },
    },
  } as unknown as RunContext;
  return { ctx, proxy, session, setups };
}

const computer = (id: string) => ({ id }) as ComputerRef;
const withCredential = { OTHER: "kept", FAKE_PROXY_CREDENTIAL: CREDENTIAL };

afterEach(() => {
  vi.useRealTimers();
});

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

  it("runs a command without the proxy, saying why, and tries an unreachable proxy again on the next", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let failure: Error | undefined = new Error("offline");
    const { ctx, session } = setup({
      session: async () => {
        if (failure) throw failure;
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(await run()).toEqual({
      env: withCredential,
      notice: expect.stringContaining("Fake Proxy could not be reached"),
    });
    failure = new CredentialProxyRefused();
    expect((await run()).notice).toContain("Fake Proxy refused the saved fake-proxy-credential");
    // A refusal is the proxy's answer, so the commands of the next minute share it.
    failure = undefined;
    expect((await run()).notice).toContain("Fake Proxy refused the saved fake-proxy-credential");
    expect(session).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await run()).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    expect(session).toHaveBeenCalledTimes(3);
  });

  it("reads the session again a minute later, so a session ended meanwhile is noticed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let over = false;
    const { ctx, session, setups } = setup({
      session: async () => {
        if (over) throw new CredentialProxyRefused();
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect((await run()).env).toEqual({ ...withCredential, ...PROXY_ENV });
    over = true;
    vi.advanceTimersByTime(59_000);
    expect((await run()).env).toEqual({ ...withCredential, ...PROXY_ENV });
    vi.advanceTimersByTime(1_000);
    expect(await run()).toEqual({
      env: withCredential,
      notice: expect.stringContaining("Its connection may have ended"),
    });
    expect(session).toHaveBeenCalledTimes(2);
    expect(setups).toHaveLength(1);
  });

  it("reads the session again at its end", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { ctx, session } = setup({ expiresAt: new Date(Date.now() + 10_000) });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    await run();
    vi.advanceTimersByTime(9_000);
    await run();
    expect(session).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1_000);
    await run();
    expect(session).toHaveBeenCalledTimes(2);
  });

  it("serves a read for a minute from its answer, however long the read took", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { ctx, session } = setup({
      session: async () => {
        vi.advanceTimersByTime(50_000);
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    await run();
    vi.advanceTimersByTime(59_000);
    await run();
    expect(session).toHaveBeenCalledOnce();
  });

  it("lets a fresh read, as connecting makes, replace the answer commands share", async () => {
    let paused = true;
    const { ctx, proxy, session } = setup({
      session: async () => {
        if (paused) throw new CredentialProxyPaused();
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect((await run()).notice).toContain("paused");
    paused = false;
    await credentialProxySession(ctx, proxy, CREDENTIAL, { fresh: true });
    expect(await run()).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    expect(session).toHaveBeenCalledTimes(2);
  });

  it("adds none of the proxy's own settings once the vault gives one of them", async () => {
    const defaultEnv = { ONECLI_AGENT_TOKEN: CREDENTIAL, ONECLI_API_HOST: "https://api" };
    const { ctx, setups } = setup({ defaultEnv });
    // Without one, the commands get them all.
    expect(await credentialProxyEnvironment(ctx, computer("a"), withCredential)).toEqual({
      env: { ...withCredential, ...defaultEnv, ...PROXY_ENV },
    });
    // An owner's own address never gets the proxy's credential with it, nor the other way round.
    const owners: Record<string, string>[] = [
      { ONECLI_API_HOST: "https://fake-owner-host" },
      { ONECLI_AGENT_TOKEN: "fake-owner-token" },
    ];
    for (const own of owners) {
      const env = { ...withCredential, ...own };
      expect(await credentialProxyEnvironment(ctx, computer("a"), env)).toEqual({
        env: { ...env, ...PROXY_ENV },
      });
    }
    // One the vault holds but could not read is the owner's own too: the command runs without it.
    expect(
      await credentialProxyEnvironment(ctx, computer("a"), withCredential, ["ONECLI_API_HOST"]),
    ).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    // The setup reads the proxy's own settings, whatever the vault holds.
    expect(setups[0]?.env).toEqual({
      ...PROXY_ENV,
      ONECLI_AGENT_TOKEN: CREDENTIAL,
      ONECLI_API_HOST: "https://api",
    });
  });

  it("adds none of the proxy's own settings once the vault gives another with their prefix", async () => {
    // The test proxy's credential, FAKE_PROXY_CREDENTIAL, has the prefix too, and is no setting.
    const defaultEnv = { FAKE_TOKEN: CREDENTIAL, FAKE_HOST: "https://api" };
    const { ctx } = setup({ defaultEnv, defaultEnvPrefix: "FAKE_" });
    expect(await credentialProxyEnvironment(ctx, computer("a"), withCredential)).toEqual({
      env: { ...withCredential, ...defaultEnv, ...PROXY_ENV },
    });
    // An owner's own key, which the proxy's tools would send to the proxy's host.
    const owners: [Record<string, string>, string[]][] = [
      [{ ...withCredential, FAKE_OWNER_KEY: "fake-owner-key" }, []],
      [withCredential, ["FAKE_OWNER_KEY"]],
    ];
    for (const [env, unset] of owners) {
      expect(await credentialProxyEnvironment(ctx, computer("a"), env, unset)).toEqual({
        env: { ...env, ...PROXY_ENV },
      });
    }
  });

  it("adds none of the proxy's own settings once the computer's own environment has another", async () => {
    const defaultEnv = { FAKE_TOKEN: CREDENTIAL, FAKE_HOST: "https://api" };
    const run = async (computerEnv: Record<string, string>) => {
      const { ctx } = setup({
        defaultEnv,
        defaultEnvPrefix: "FAKE_",
        // What a setup prints is not read as the computer's settings.
        setupCommand: "echo FAKE_PRINTED=1; echo credential-proxy-inherited",
        computerEnv,
      });
      return credentialProxyEnvironment(ctx, computer("a"), withCredential);
    };
    // A key of the owner's own, which the proxy's tools would mix with its credential and address.
    expect(await run({ FAKE_OWNER_KEY: "fake-owner-key" })).toEqual({
      env: { ...withCredential, ...PROXY_ENV },
    });
    // The computer's own copies of the settings the proxy gives, and of the credential, are
    // replaced instead, as other names are kept.
    expect(
      await run({
        FAKE_HOST: "https://fake-owner-host",
        FAKE_PROXY_CREDENTIAL: "fake-owner-credential",
        OTHER_FAKE_KEY: "fake-other",
      }),
    ).toEqual({ env: { ...withCredential, ...defaultEnv, ...PROXY_ENV } });
  });

  it("reads a pause again at the session's known end, so one that ended says so", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let answer: "live" | "paused" | "over" = "live";
    const { ctx, session } = setup({
      expiresAt: new Date(Date.now() + 65_000),
      session: async () => {
        if (answer === "paused") throw new CredentialProxyPaused();
        if (answer === "over") throw new CredentialProxyRefused();
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    await run();
    answer = "paused";
    vi.advanceTimersByTime(60_000);
    expect((await run()).notice).toContain("don't connect again");
    // The session's end comes before the pause's minute is up.
    answer = "over";
    vi.advanceTimersByTime(5_000);
    expect((await run()).notice).toContain("Its connection may have ended");
    expect(session).toHaveBeenCalledTimes(3);
  });

  it("says a paused connection works again by itself, without connecting again", async () => {
    const { ctx } = setup({
      session: async () => {
        throw new CredentialProxyPaused();
      },
    });
    const { env, notice } = await credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(env).toEqual(withCredential);
    expect(notice).toContain("Fake Proxy paused the saved fake-proxy-credential");
    expect(notice).toContain("don't connect again");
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
