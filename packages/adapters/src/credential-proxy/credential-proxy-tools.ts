import type { CredentialProxyProvider } from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxySignUpEnded,
  CredentialProxyWrongKind,
} from "@rakazo/adapter-kit";
import { commandVariableName } from "@rakazo/contracts";
import { withAbort } from "@rakazo/core";
import type { RunContext } from "../runs/assembly/run-context.js";
import { addRunSecrets, isRunTainted, recordVaultUse } from "../runs/assembly/run-context.js";
import { runPromotesMidTurnNarration } from "../runs/assembly/run-replies.prompt.js";
import { publishNarrationBeforeAsk } from "../runs/lifecycle/run-progress.js";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { isCommandCredential } from "../secrets/bot-secret-destination.js";
import {
  findBotSecret,
  HIDDEN_ITEM,
  isSecretAlreadySaved,
  storeBotSecret,
  VaultItemRefusedError,
} from "../secrets/bot-secrets.js";
import { usableVaultFields, vaultFields } from "../secrets/vault/vault-access.js";
import { commandRedactionForms } from "../secrets/vault/vault-redaction.js";
import { isUnreadableVaultValue, openVaultValue } from "../secrets/vault/vault-values.js";
import {
  CREDENTIAL_PROXY_CODE_NOT_SHOWN,
  CREDENTIAL_PROXY_UNAVAILABLE,
  CREDENTIAL_PROXY_WAIT_ENDED,
  CREDENTIAL_PROXY_WAIT_STOPPED,
  credentialProxyAlreadySaved,
  credentialProxyChangedMeanwhile,
  credentialProxyConnected,
  credentialProxyNameTaken,
  credentialProxyNotSaved,
  credentialProxyPaused,
  credentialProxySignUpEnded,
  credentialProxySignUpStarted,
  credentialProxyWrongKind,
} from "./credential-proxy.prompt.js";
import { CONNECT_CREDENTIAL_PROXY } from "./credential-proxy.tool-definition.js";
import { credentialProxyRunState, credentialProxySession } from "./credential-proxy-shell.js";

/** Waiting ends with the run, or when this process starts stopping so it can hand the run on. */
function waitSignal(ctx: RunContext) {
  const { stoppingSignal } = ctx.deps;
  return stoppingSignal
    ? AbortSignal.any([ctx.context.signal, stoppingSignal])
    : ctx.context.signal;
}

/**
 * Whoever approves a sign-up picks where this bot's shell calls go, so starting one that outside
 * text may have asked for is the owner's to allow each time. Waiting on a started one asks nothing.
 * A call let through to wait stays a wait: if its sign-up ends first, it starts no other.
 */
export async function credentialProxySignUpHeld(
  ctx: RunContext,
  call: { name: string; executionId: string },
) {
  if (call.name !== CONNECT_CREDENTIAL_PROXY) return false;
  const state = credentialProxyRunState(ctx);
  if (state.signUp) {
    state.waits.set(call.executionId, state.signUp);
    return false;
  }
  return isRunTainted(ctx);
}

/**
 * The name the proxy's credential is saved under in the vault this Space uses. Shell commands find
 * it by its variable, so another name with the same one, such as `onecli_agent_credential`, is it.
 */
async function savedCredentialName(ctx: RunContext, proxy: CredentialProxyProvider) {
  const { prisma } = ctx.deps;
  const variable = commandVariableName(proxy.credentialName);
  const rows = await prisma.vaultCredential.findMany({
    where: await vaultFields(prisma, ctx.run),
    select: { name: true, auth: true },
  });
  const same = rows.filter(
    (row) => isCommandCredential(row.auth) && commandVariableName(row.name) === variable,
  );
  return (
    same.find((row) => row.name === proxy.credentialName)?.name ??
    same[0]?.name ??
    proxy.credentialName
  );
}

/**
 * What the proxy makes of the credential this bot may use under `name`, read now from
 * the vault this Space uses. One it refuses, or one that can never be read again, is to be
 * replaced, but only while the item stays as read here. A key of another kind, such as the
 * provider's own API key, is the owner's and is kept. Not reaching the proxy, or the vault's key
 * for now, throws, so a credential that may still work is never replaced.
 */
async function savedCredentialState(
  ctx: RunContext,
  proxy: CredentialProxyProvider,
  name: string,
): Promise<
  | { works: { expiresAt: Date | null } }
  | "paused"
  | "other"
  | "wrongKind"
  | { replaces: { id: string; ciphertext: string } }
  | undefined
> {
  const { prisma, secretStore } = ctx.deps;
  const row = await prisma.vaultCredential.findFirst({
    where: { ...(await usableVaultFields(prisma, ctx.run)), name },
  });
  if (!row) return undefined;
  // Only a command variable is ever read and sent to the proxy.
  if (!isCommandCredential(row.auth)) return "other";
  const replace = { replaces: { id: row.id, ciphertext: row.ciphertext } };
  let credential: string;
  try {
    credential = await openVaultValue(prisma, secretStore, row, ctx.context.signal);
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    if (isUnreadableVaultValue(error)) return replace;
    throw error;
  }
  addRunSecrets(ctx, commandRedactionForms(credential));
  // The vault gives the bot's connect call this value, to check its session with the proxy: a use
  // the owner sees in the Vault, as a command variable is, whether or not the proxy takes it.
  await recordVaultUse(ctx, CONNECT_CREDENTIAL_PROXY, {
    id: row.id,
    name: row.name,
    spaceId: row.spaceId,
    kind: "command",
  });
  try {
    // Read afresh, so a session ended or resumed a moment ago counts, and the commands after
    // this share the answer.
    const { expiresAt } = await credentialProxySession(ctx, proxy, credential, { fresh: true });
    return { works: { expiresAt } };
  } catch (error) {
    if (error instanceof CredentialProxyWrongKind) return "wrongKind";
    if (error instanceof CredentialProxyRefused) return replace;
    if (error instanceof CredentialProxyPaused) return "paused";
    throw error;
  }
}

/**
 * Connects the bot to the deployment's credential proxy. The first call starts a sign-up and
 * answers its link and code; the next waits while the person approves, then saves the new
 * credential in the vault this Space uses, as the command variable the proxy reads. A saved one
 * the proxy refuses, such as after its connection ended, is replaced where it is, so the bots it
 * is limited to stay the same; a paused one is kept, since it works again by itself. The sign-up
 * lives in this attempt only: a run that ends first leaves the person to ask again. Calls run one
 * at a time, so parallel ones never start or save over each other.
 */
export const credentialProxyTools: ToolHandlers = {
  async [CONNECT_CREDENTIAL_PROXY](ctx, call) {
    const proxy = ctx.providers.credentialProxy;
    // A runtime can emit a tool it was not offered, and only the owner's own chat is.
    if (!proxy || !ctx.tools.offered.some((tool) => tool.name === CONNECT_CREDENTIAL_PROXY)) {
      return call.finish({ error: CREDENTIAL_PROXY_UNAVAILABLE });
    }
    const state = credentialProxyRunState(ctx);
    const turn = state.connecting.then(() => connect(ctx, proxy, state, call.executionId));
    // The next call waits for this one to settle. A failure reaches this caller through `turn`.
    state.connecting = Promise.allSettled([turn]);
    return call.finish(await turn);
  },
};

async function connect(
  ctx: RunContext,
  proxy: CredentialProxyProvider,
  state: ReturnType<typeof credentialProxyRunState>,
  executionId: string,
): Promise<Record<string, unknown>> {
  const { deps, run } = ctx;
  // A call queued behind another does nothing once the run is cancelled.
  ctx.context.signal.throwIfAborted();
  // A call let through to wait answers for the sign-up it was let through for. Once another call
  // finished it, it answers what that came to, and it never starts one: that would skip the hold.
  const admitted = state.waits.get(executionId);
  state.waits.delete(executionId);
  if (admitted && state.signUp !== admitted) {
    return admitted.outcome ?? { error: CREDENTIAL_PROXY_WAIT_ENDED };
  }
  const started = state.signUp;
  if (!started) {
    const name = await savedCredentialName(ctx, proxy);
    const saved = await findBotSecret(deps.prisma, run, name);
    if (saved && "hidden" in saved) return { error: HIDDEN_ITEM };
    const savedState = saved ? await savedCredentialState(ctx, proxy, name) : undefined;
    // Saved, but no longer for this bot to use: blocked or limited away meanwhile.
    if (saved && !savedState) return { error: HIDDEN_ITEM };
    if (savedState === "other") return { error: credentialProxyNameTaken(name) };
    if (savedState === "wrongKind") {
      return { error: credentialProxyWrongKind(proxy.displayName, name) };
    }
    if (typeof savedState === "object" && "works" in savedState) {
      const { expiresAt } = savedState.works;
      return { error: credentialProxyAlreadySaved(proxy.displayName, name, expiresAt) };
    }
    if (savedState === "paused") {
      return { error: credentialProxyPaused(proxy.displayName, name) };
    }
    // The vault reads can outlast a cancel: a sign-up is never started after one, and an in-flight
    // start gives up at once on cancel so queued calls unblock and a late answer is ignored.
    ctx.context.signal.throwIfAborted();
    const request = await withAbort(
      proxy.signUp({ name: ctx.bot.name }, ctx.context),
      ctx.context.signal,
    );
    state.signUp = {
      request,
      name,
      replaces: typeof savedState === "object" ? savedState.replaces : undefined,
    };
    return {
      verificationUrl: request.verificationUrl,
      userCode: request.userCode,
      expiresAt: request.expiresAt.toISOString(),
      next: credentialProxySignUpStarted(proxy.displayName),
    };
  }
  const { request: signUp, name, replaces } = started;
  // What came of the sign-up, kept for the calls let through to wait on it too.
  const settle = (outcome: Record<string, unknown>) => {
    started.outcome = outcome;
    if (state.signUp === started) state.signUp = undefined;
    return outcome;
  };
  // The text the bot wrote before this call holds the link and code the person needs.
  await publishNarrationBeforeAsk(ctx);
  const shown = ctx.state.reply.narrationSoFar;
  if (
    runPromotesMidTurnNarration(run.trigger) &&
    !(shown.includes(signUp.userCode) && shown.includes(signUp.verificationUrl))
  ) {
    return { error: CREDENTIAL_PROXY_CODE_NOT_SHOWN };
  }
  const signal = waitSignal(ctx);
  let credential: string;
  let expiresAt: Date | null;
  try {
    ({ credential, expiresAt } = await signUp.wait(signal));
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    if (error instanceof CredentialProxySignUpEnded) {
      return settle({ error: credentialProxySignUpEnded(proxy.displayName, error.reason) });
    }
    if (signal.aborted) return settle({ error: CREDENTIAL_PROXY_WAIT_STOPPED });
    // Anything else may pass: the sign-up stays, and calling again goes on waiting.
    throw error;
  }
  addRunSecrets(ctx, commandRedactionForms(credential));
  try {
    await storeBotSecret({
      prisma: deps.prisma,
      secretStore: deps.secretStore,
      scope: run,
      destination: { name, origin: "", auth: { type: "command" } },
      plaintext: credential,
      // A refused credential is replaced where it is, keeping the bots it is limited to, unless
      // the item changed or went while the person approved.
      createOnly: !replaces,
      unchanged: replaces,
    });
  } catch (error) {
    // Saved or changed meanwhile, or refused for a reason the person can act on (a full vault).
    // Anything else is not for the model to read.
    if (isSecretAlreadySaved(error)) {
      return settle({
        error: credentialProxyChangedMeanwhile(proxy.displayName, name),
      });
    }
    if (error instanceof VaultItemRefusedError) {
      return settle({ error: credentialProxyNotSaved(proxy.displayName, error.message) });
    }
    settle({ error: CREDENTIAL_PROXY_WAIT_ENDED });
    throw error;
  }
  return settle({
    connected: true,
    saved: name,
    next: credentialProxyConnected(proxy.displayName, expiresAt),
  });
}
