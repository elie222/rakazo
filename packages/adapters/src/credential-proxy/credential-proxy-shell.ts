import type {
  ComputerRef,
  CredentialProxyProvider,
  CredentialProxySession,
} from "@rakazo/adapter-kit";
import { CredentialProxyPaused, CredentialProxyRefused } from "@rakazo/adapter-kit";
import { commandVariableName } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";
import type { RunContext } from "../runs/assembly/run-context.js";
import { addRunSecrets } from "../runs/assembly/run-context.js";
import { credentialProxySkippedNotice } from "./credential-proxy.prompt.js";

/** Enough for the setup's two small downloads on a slow network. */
const SETUP_TIMEOUT_MS = 60_000;
/**
 * How long one read of a session serves the commands after it. A session someone ends is then
 * noticed within this time, and one that runs out at its end.
 */
const SESSION_RECHECK_MS = 60_000;

export function credentialProxyRunState(ctx: RunContext) {
  ctx.state.credentialProxy ??= {
    sessions: new Map(),
    setUp: new Map(),
    connecting: Promise.resolve(),
    waits: new Map(),
  };
  return ctx.state.credentialProxy;
}

/**
 * The proxy's session for a credential, read again a minute after the last answer or at the
 * session's end, as last read: a pause before that end is read again then too. Commands meanwhile
 * share the read, one still in flight or a refusal or pause too; any other failure is tried again
 * by the next command. `fresh` reads now, as connecting does, and the commands after it share that
 * answer.
 */
export function credentialProxySession(
  ctx: RunContext,
  proxy: CredentialProxyProvider,
  credential: string,
  { fresh = false } = {},
): Promise<CredentialProxySession> {
  const { sessions } = credentialProxyRunState(ctx);
  const cached = sessions.get(credential);
  if (!fresh && cached && Date.now() < cached.until) return cached.read;
  // Served until it answers, then for a minute from the answer.
  const read = {
    read: proxy.session(credential, ctx.context),
    until: Number.POSITIVE_INFINITY,
    end: cached?.end,
  };
  sessions.set(credential, read);
  read.read.then(
    (session) => {
      read.end = session.expiresAt?.getTime();
      read.until = Math.min(Date.now() + SESSION_RECHECK_MS, read.end ?? Number.POSITIVE_INFINITY);
    },
    (error: unknown) => {
      const now = Date.now();
      if (error instanceof CredentialProxyRefused) read.until = now + SESSION_RECHECK_MS;
      else if (error instanceof CredentialProxyPaused) {
        // A paused session can end meanwhile: once it has, it is to be connected again.
        const end = read.end !== undefined && read.end > now ? read.end : Number.POSITIVE_INFINITY;
        read.until = Math.min(now + SESSION_RECHECK_MS, end);
      } else if (sessions.get(credential) === read) sessions.delete(credential);
    },
  );
  return read.read;
}

/** A client's verbose output can print the Basic proxy authorization its proxy URL's login makes. */
function proxyAuthorizationForms(env: Record<string, string>): string[] {
  return Object.values(env).flatMap((value) => {
    if (!URL.canParse(value)) return [];
    const { username, password } = new URL(value);
    if (!password) return [];
    const login = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
    return [Buffer.from(login).toString("base64")];
  });
}

/** Starts each line of the names the probe finds, apart from what the setup prints. */
const INHERITED_MARK = "credential-proxy-inherited:";
/** The probe prints first, so the output after this many characters is the setup's own. */
const PROBE_OUTPUT_MAX = 16_384;

/**
 * A POSIX line printing the names with `prefix` in the computer's own environment, values unread.
 * A computer without `env` or `sed` prints none, and its setup still runs.
 */
function inheritedNamesProbe(prefix: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
    throw new Error("Credential proxy settings prefix is not a variable name");
  }
  return `env | sed -n 's/^\\(${prefix}[A-Za-z0-9_]*\\)=.*/${INHERITED_MARK}\\1/p'`;
}

/**
 * Sets a computer up for the proxy. Answers the names with the provider's settings prefix that the
 * computer's own environment holds, beside the ones the setup is given.
 */
async function setUp(
  ctx: RunContext,
  computer: ComputerRef,
  session: CredentialProxySession,
): Promise<string[]> {
  let code: number | undefined;
  let output = "";
  // The provider's own settings, never the vault's: its setup reads them.
  const env = { ...session.defaultEnv, ...session.env };
  const prefix = session.defaultEnvPrefix;
  const line =
    prefix === undefined
      ? session.setupCommand
      : `${inheritedNamesProbe(prefix)}\n${session.setupCommand}`;
  for await (const event of ctx.deps.sandbox.execute(
    computer,
    { argv: ["sh", "-c", line], env, timeoutMs: SETUP_TIMEOUT_MS },
    ctx.context,
  )) {
    if (event.type === "stdout" && output.length < PROBE_OUTPUT_MAX) output += event.data;
    if (event.type === "exit") code = event.code;
  }
  if (code !== 0) throw new Error(`Credential proxy setup exited with ${code ?? "no code"}`);
  if (prefix === undefined) return [];
  return output
    .split("\n")
    .flatMap((text) => (text.startsWith(INHERITED_MARK) ? [text.slice(INHERITED_MARK.length)] : []))
    .filter((name) => !Object.hasOwn(env, name));
}

/**
 * The environment of one shell command on a Linux computer, sent through the credential proxy
 * when the vault gives this bot a credential for it. The credential is a command variable, so its
 * value is already in `env` and in the run's redactions. An attempt reads each credential's session
 * at most once a minute and sets each computer up once. When the proxy can't be used, the command
 * keeps its own environment and the notice tells the bot why.
 */
export async function credentialProxyEnvironment(
  ctx: RunContext,
  computer: ComputerRef,
  env: Record<string, string>,
  /** The vault's variables that could not be read, which the command runs without. */
  unsetEnv: readonly string[] = [],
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
    session = await credentialProxySession(ctx, proxy, credential);
  } catch (error) {
    if (error instanceof CredentialProxyRefused) return skipped("refused", error);
    if (error instanceof CredentialProxyPaused) return skipped("paused", error);
    return skipped("unavailable", error);
  }
  addRunSecrets(ctx, proxyAuthorizationForms({ ...session.defaultEnv, ...session.env }));
  // A failed setup is not retried in this attempt, since it can take a minute before every command.
  const setUpKey = `${computer.id}\n${credential}`;
  let setUpDone = state.setUp.get(setUpKey);
  if (!setUpDone) {
    setUpDone = setUp(ctx, computer, session);
    state.setUp.set(setUpKey, setUpDone);
  }
  let inherited: string[];
  try {
    inherited = await setUpDone;
  } catch (error) {
    return skipped("setup", error);
  }
  // The proxy and certificate settings win. The provider's own defaults go together or not at
  // all: a setting of the provider's tools that the vault sets, or holds unread, or the computer's
  // own environment has, means the owner set up their own, which none of them may mix with.
  const defaults = session.defaultEnv ?? {};
  const prefix = session.defaultEnvPrefix;
  const credentialVariable = commandVariableName(proxy.credentialName);
  const ownSettings = [...Object.keys(env), ...unsetEnv, ...inherited].some(
    (key) =>
      key !== credentialVariable &&
      (Object.hasOwn(defaults, key) || (prefix !== undefined && key.startsWith(prefix))),
  );
  return { env: { ...env, ...(ownSettings ? {} : defaults), ...session.env } };
}
