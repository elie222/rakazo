import type {
  ComputerRef,
  CredentialProxyProvider,
  CredentialProxySession,
} from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxyWrongKind,
} from "@rakazo/adapter-kit";
import { commandVariableName } from "@rakazo/contracts";
import { requestDeadline, withAbort } from "@rakazo/core";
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
/**
 * How long a read that failed otherwise, the proxy unreachable for one, serves the commands after
 * it: during an outage a command then runs at once without the proxy, and a blip costs seconds.
 */
const FAILED_READ_RECHECK_MS = 15_000;
/**
 * The longest a session read holds the commands waiting on it. One slower counts as the proxy
 * unreachable: the commands run without it and say why.
 */
const SESSION_READ_TIMEOUT_MS = 10_000;

export function credentialProxyRunState(ctx: RunContext) {
  ctx.state.credentialProxy ??= {
    sessions: new Map(),
    setUp: new Map(),
    connecting: Promise.resolve(),
    waits: new Map(),
  };
  return ctx.state.credentialProxy;
}

/** One read of the proxy's session, given up after its deadline even if the provider hangs. */
function readSession(ctx: RunContext, proxy: CredentialProxyProvider, credential: string) {
  const deadline = requestDeadline(
    SESSION_READ_TIMEOUT_MS,
    "The credential proxy did not answer in time",
    ctx.context.signal,
  );
  const read = proxy.session(credential, { ...ctx.context, signal: deadline.signal });
  return withAbort(read, deadline.signal).finally(deadline.dispose);
}

/**
 * The proxy's session for a credential, read again a minute after the last answer or at the
 * session's end, as last read: a pause before that end is read again then too. Commands meanwhile
 * share the read, one still in flight or a refusal or pause too; any other failure is shared for
 * a few seconds, one past the read's deadline too. `fresh` reads now, as connecting does, and the
 * commands after it share that answer.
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
    read: readSession(ctx, proxy, credential),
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
      } else read.until = now + FAILED_READ_RECHECK_MS;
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

async function setUp(ctx: RunContext, computer: ComputerRef, session: CredentialProxySession) {
  let code: number | undefined;
  // The provider's own settings, never the vault's: its setup reads them.
  const env = { ...session.defaultEnv, ...session.env };
  for await (const event of ctx.deps.sandbox.execute(
    computer,
    { argv: ["sh", "-c", session.setupCommand], env, timeoutMs: SETUP_TIMEOUT_MS },
    ctx.context,
  )) {
    if (event.type === "exit") code = event.code;
  }
  if (code !== 0) throw new Error(`Credential proxy setup exited with ${code ?? "no code"}`);
}

/** Rakazo's own namespace, which no command variable can use, carries the defaults to the shell. */
const DEFAULT_CARRIER = "RAKAZO_PROXY_DEFAULT_";
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Bash run in the command's own shell before the command, after the shell's startup files: it
 * exports the provider's defaults under their own names only when, by then, no shell variable under
 * any of them or with `prefix` is set, exported or not, the credential's apart, and every default
 * still arrived. A computer or a login profile can set one. It lists names, never values, and
 * exports none when it cannot list them.
 */
function defaultsPrelude(
  names: readonly string[],
  prefix: string | undefined,
  credentialVariable: string,
): string {
  const owned = [...names, ...(prefix === undefined ? [] : [`${prefix}*`])].join("|");
  const carriers = names.map((name) => `${DEFAULT_CARRIER}${name}`);
  return [
    "__rakazo_own=",
    // A startup file that drops one leaves the set incomplete, so none go.
    ...carriers.map((carrier) => `[ -n "\${${carrier}+set}" ] || __rakazo_own=1`),
    "__rakazo_names=$(compgen -v) || __rakazo_own=1",
    "while IFS= read -r __rakazo_name; do",
    `  case $__rakazo_name in ${credentialVariable}) ;; ${owned}) __rakazo_own=1 ;; esac`,
    'done <<< "$__rakazo_names"',
    `[ -n "$__rakazo_own" ] || export ${names.map((name) => `${name}="$${DEFAULT_CARRIER}${name}"`).join(" ")}`,
    `unset ${carriers.join(" ")} __rakazo_own __rakazo_names __rakazo_name`,
  ].join("\n");
}

/**
 * The environment of one shell command on a Linux computer, sent through the credential proxy
 * when the vault gives this bot a credential for it. The credential is a command variable, so its
 * value is already in `env` and in the run's redactions. An attempt reads each credential's session
 * at most once a minute and sets each computer up once. When the proxy can't be used, the command
 * keeps its own environment and the notice tells the bot why. `prelude`, when there is one, is bash
 * to run in the command's own shell just before the command.
 */
export async function credentialProxyEnvironment(
  ctx: RunContext,
  computer: ComputerRef,
  env: Record<string, string>,
  /** The vault's variables that could not be read, which the command runs without. */
  unsetEnv: readonly string[] = [],
): Promise<{ env: Record<string, string>; notice?: string; prelude?: string }> {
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
    if (error instanceof CredentialProxyWrongKind) return skipped("wrongKind", error);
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
  try {
    await setUpDone;
  } catch (error) {
    return skipped("setup", error);
  }
  // The proxy and certificate settings win. The provider's own defaults go together or not at
  // all: a setting of the provider's tools that the vault sets or holds unread, or that the shell
  // has once started, means the owner set up their own, which none of them may mix with.
  const defaults = session.defaultEnv ?? {};
  const prefix = session.defaultEnvPrefix;
  const credentialVariable = commandVariableName(proxy.credentialName);
  const ownSettings = [...Object.keys(env), ...unsetEnv].some(
    (key) =>
      key !== credentialVariable &&
      (Object.hasOwn(defaults, key) || (prefix !== undefined && key.startsWith(prefix))),
  );
  const names = Object.keys(defaults);
  // A name the shell could not take as written is a reason to give none.
  const writable = [...names, credentialVariable, ...(prefix === undefined ? [] : [prefix])].every(
    (name) => VARIABLE_NAME.test(name),
  );
  if (ownSettings || names.length === 0 || !writable) return { env: { ...env, ...session.env } };
  const carried = Object.fromEntries(
    Object.entries(defaults).map(([name, value]) => [`${DEFAULT_CARRIER}${name}`, value]),
  );
  return {
    env: { ...env, ...carried, ...session.env },
    prelude: defaultsPrelude(names, prefix, credentialVariable),
  };
}
