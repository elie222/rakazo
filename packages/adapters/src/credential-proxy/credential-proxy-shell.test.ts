import { spawnSync } from "node:child_process";
import type {
  CommandRequest,
  ComputerRef,
  CredentialProxyProvider,
  ProcessEvent,
} from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxyWrongKind,
} from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import { credentialProxyEnvironment, credentialProxySession } from "./credential-proxy-shell.js";

const CREDENTIAL = "fake-agent-credential";
const PROXY_ENV = { HTTPS_PROXY: "https://x:fake@gateway.example.test:443" };

function setup(
  answers: {
    session?: (signal: AbortSignal) => Promise<void>;
    setupExit?: number;
    expiresAt?: Date;
    defaultEnv?: Record<string, string>;
    defaultEnvPrefix?: string;
  } = {},
) {
  const session = vi.fn(async (_credential: string, context: { signal: AbortSignal }) => {
    await answers.session?.(context.signal);
    return {
      env: PROXY_ENV,
      defaultEnv: answers.defaultEnv,
      defaultEnvPrefix: answers.defaultEnvPrefix,
      setupCommand: "fake-setup",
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
          yield { type: "exit", code: answers.setupExit ?? 0 } satisfies ProcessEvent;
        },
      },
    },
  } as unknown as RunContext;
  return { ctx, proxy, session, setups };
}

const computer = (id: string) => ({ id }) as ComputerRef;
const withCredential = { OTHER: "kept", FAKE_PROXY_CREDENTIAL: CREDENTIAL };

/**
 * The variables a command sees in its own bash, as the computer starts it: with the computer's own
 * environment, then `startup` as its login files would run, then the prelude.
 */
function commandSees(
  proxied: { env: Record<string, string>; prelude?: string },
  {
    computerEnv = {},
    startup = "",
  }: { computerEnv?: Record<string, string>; startup?: string } = {},
): Record<string, string> {
  const print = `"${process.execPath}" -e 'process.stdout.write(JSON.stringify(process.env))'`;
  const ran = spawnSync("bash", ["-c", [startup, proxied.prelude ?? "", print].join("\n")], {
    env: { PATH: process.env.PATH, ...computerEnv, ...proxied.env },
    encoding: "utf8",
  });
  const seen: Record<string, string> = JSON.parse(ran.stdout);
  return Object.fromEntries(
    Object.entries(seen).filter(([name]) =>
      /^(FAKE_|ONECLI_|RAKAZO_|OTHER|HTTPS_PROXY$)/.test(name),
    ),
  );
}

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

  it("runs a command without the proxy, saying why, and tries an unreachable proxy again soon", async () => {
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
    // During an outage the next commands share that answer, so none waits on the proxy again.
    failure = new CredentialProxyRefused();
    expect((await run()).notice).toContain("Fake Proxy could not be reached");
    expect(session).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(15_000);
    expect((await run()).notice).toContain("Fake Proxy refused the saved fake-proxy-credential");
    // A refusal is the proxy's answer, so the commands of the next minute share it.
    failure = undefined;
    expect((await run()).notice).toContain("Fake Proxy refused the saved fake-proxy-credential");
    expect(session).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);
    expect(await run()).toEqual({ env: { ...withCredential, ...PROXY_ENV } });
    expect(session).toHaveBeenCalledTimes(3);
  });

  it("runs commands without a proxy that does not answer in time, cancelling its read", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const reads: AbortSignal[] = [];
    const { ctx, session } = setup({
      // A provider that never settles, whatever its signal does.
      session: (signal) => {
        reads.push(signal);
        return new Promise<void>(() => undefined);
      },
    });
    const run = () => credentialProxyEnvironment(ctx, computer("a"), withCredential);
    const waiting = Promise.all([run(), run()]);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(reads[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const unreachable = {
      env: withCredential,
      notice: expect.stringContaining("Fake Proxy could not be reached"),
    };
    expect(await waiting).toEqual([unreachable, unreachable]);
    expect(reads[0]?.aborted).toBe(true);
    // Shared like any outage, so the next command runs at once.
    expect(await run()).toEqual(unreachable);
    expect(session).toHaveBeenCalledOnce();
  });

  it("stops waiting for the proxy when the run is cancelled", async () => {
    const run = new AbortController();
    const { ctx } = setup({ session: () => new Promise<void>(() => undefined) });
    Object.assign(ctx.context, { signal: run.signal });
    const command = credentialProxyEnvironment(ctx, computer("a"), withCredential);
    run.abort(new Error("run cancelled"));
    await expect(command).rejects.toThrow("run cancelled");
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
    // Without one, the commands get them all, and nothing that carried them there.
    const proxied = await credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(commandSees(proxied)).toEqual({ ...withCredential, ...defaultEnv, ...PROXY_ENV });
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
    // So is one the computer or a login file exports: the owner's own address stays alone.
    const owner = { ONECLI_API_HOST: "https://fake-owner-host" };
    expect(commandSees(proxied, { computerEnv: owner })).toEqual({
      ...withCredential,
      ...PROXY_ENV,
      ...owner,
    });
    expect(
      commandSees(proxied, { startup: "export ONECLI_API_HOST=https://fake-owner-host" }),
    ).toEqual({ ...withCredential, ...PROXY_ENV, ...owner });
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
    const proxied = await credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(commandSees(proxied)).toEqual({ ...withCredential, ...defaultEnv, ...PROXY_ENV });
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

  it("adds none of the proxy's own settings once the command's shell has another", async () => {
    const defaultEnv = { FAKE_TOKEN: CREDENTIAL, FAKE_HOST: "https://api" };
    const { ctx } = setup({ defaultEnv, defaultEnvPrefix: "FAKE_" });
    const proxied = await credentialProxyEnvironment(ctx, computer("a"), withCredential);
    const alone = { ...withCredential, ...PROXY_ENV };
    // A key of the owner's own, which the proxy's tools would mix with its credential and address,
    // from the computer or a login file run before the command.
    const key = { FAKE_OWNER_KEY: "fake-owner-key" };
    expect(commandSees(proxied, { computerEnv: key })).toEqual({ ...alone, ...key });
    expect(commandSees(proxied, { startup: "export FAKE_OWNER_KEY=fake-owner-key" })).toEqual({
      ...alone,
      ...key,
    });
    // Names are read, never values: one that only looks like a setting is none.
    const lookalike = { OTHER_LINES: "first\nFAKE_OWNER_KEY=fake-owner-key" };
    expect(commandSees(proxied, { computerEnv: lookalike })).toEqual({
      ...alone,
      ...defaultEnv,
      ...lookalike,
    });
    // The computer's own credential is the vault's in the command, so it is no setting either.
    expect(
      commandSees(proxied, { computerEnv: { FAKE_PROXY_CREDENTIAL: "fake-owner-credential" } }),
    ).toEqual({ ...alone, ...defaultEnv });
    // A shell that cannot list its names gets none of them.
    expect(commandSees(proxied, { startup: "compgen() { return 1; }" })).toEqual(alone);
    // A login file's own setting counts unexported too, as the command's shell has it.
    expect(commandSees(proxied, { startup: "FAKE_OWNER_KEY=fake-owner-key" })).toEqual(alone);
    // One that drops a default leaves the set incomplete, so none go.
    expect(commandSees(proxied, { startup: "unset RAKAZO_PROXY_DEFAULT_FAKE_HOST" })).toEqual(
      alone,
    );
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

  it("asks for a key of another kind to be moved, as connecting would replace it", async () => {
    const { ctx } = setup({
      session: async () => {
        throw new CredentialProxyWrongKind();
      },
    });
    const { env, notice } = await credentialProxyEnvironment(ctx, computer("a"), withCredential);
    expect(env).toEqual(withCredential);
    expect(notice).toContain("holds a key that is not a Fake Proxy connection");
    expect(notice).toContain("move that key to another name or remove it in the Vault");
    expect(notice).not.toContain("may have ended");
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
