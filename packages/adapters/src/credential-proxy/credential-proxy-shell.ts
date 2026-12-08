import type { ComputerRef, CredentialProxySession } from "@rakazo/adapter-kit";
import { CredentialProxyRefused } from "@rakazo/adapter-kit";
import { commandVariableName } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import { credentialProxySkippedNotice } from "./credential-proxy.prompt.js";

/** Enough for the setup's two small downloads on a slow network. */
const SETUP_TIMEOUT_MS = 60_000;

export function credentialProxyRunState(ctx: RunContext) {
  ctx.state.credentialProxy ??= { sessions: new Map(), setUp: new Map() };
  return ctx.state.credentialProxy;
}

/** One promise per key, kept while it has not failed, so a failure is tried again next time. */
function remember<T>(cache: Map<string, Promise<T>>, key: string, start: () => Promise<T>) {
  const cached = cache.get(key);
  if (cached) return cached;
  const started = start();
  cache.set(key, started);
  started.catch(() => cache.delete(key));
  return started;
}

async function setUp(ctx: RunContext, computer: ComputerRef, session: CredentialProxySession) {
  let code: number | undefined;
  for await (const event of ctx.deps.sandbox.execute(
    computer,
    { argv: ["sh", "-c", session.setupCommand], env: session.env, timeoutMs: SETUP_TIMEOUT_MS },
    ctx.context,
  )) {
    if (event.type === "exit") code = event.code;
  }
  if (code !== 0) throw new Error(`Credential proxy setup exited with ${code ?? "no code"}`);
}

/**
 * The environment of one shell command on a Linux computer, sent through the credential proxy
 * when the vault gives this bot a credential for it. The credential is a command variable, so its
 * value is already in `env` and in the run's redactions. An attempt opens one session per
 * credential and sets each computer up once per boot. When the proxy can't be used, the command keeps its
 * own environment and the notice tells the bot why.
 */
export async function credentialProxyEnvironment(
  ctx: RunContext,
  computer: ComputerRef,
  env: Record<string, string>,
): Promise<{ env: Record<string, string>; notice?: string }> {
  const proxy = ctx.providers.credentialProxy;
  const credential = proxy && env[commandVariableName(proxy.credentialName)];
  if (!proxy || !credential) return { env };
  const state = credentialProxyRunState(ctx);
  const skipped = (reason: Parameters<typeof credentialProxySkippedNotice>[1], error: unknown) => {
    ctx.context.signal.throwIfAborted();
    getLogger().warn("credential proxy skipped", {
      reason,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return {
      env,
      notice: credentialProxySkippedNotice(proxy.displayName, reason, proxy.credentialName),
    };
  };
  let session: CredentialProxySession;
  try {
    session = await remember(state.sessions, credential, () =>
      proxy.session(credential, ctx.context),
    );
  } catch (error) {
    return skipped(error instanceof CredentialProxyRefused ? "refused" : "unavailable", error);
  }
  // A started or replaced computer lost what the setup wrote; otherwise a failed setup is not
  // retried, since it can take a minute before every command.
  let setUpDone = state.setUp.get(computer.id);
  if (!setUpDone || computer.fresh || computer.started) {
    setUpDone = setUp(ctx, computer, session);
    state.setUp.set(computer.id, setUpDone);
  }
  try {
    await setUpDone;
  } catch (error) {
    return skipped("setup", error);
  }
  return { env: { ...env, ...session.env } };
}
