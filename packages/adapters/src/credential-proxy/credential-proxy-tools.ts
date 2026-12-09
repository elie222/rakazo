import type { CredentialProxyProvider } from "@rakazo/adapter-kit";
import {
  CredentialProxyPaused,
  CredentialProxyRefused,
  CredentialProxySignUpEnded,
} from "@rakazo/adapter-kit";
import type { RunContext } from "../runs/assembly/run-context.js";
import { addRunSecrets, isRunTainted } from "../runs/assembly/run-context.js";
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
import { usableVaultFields } from "../secrets/vault/vault-access.js";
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
  credentialProxyPaused,
  credentialProxySignUpEnded,
  credentialProxySignUpStarted,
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
    state.waits.add(call.executionId);
    return false;
  }
  return isRunTainted(ctx);
}

/**
 * What the proxy makes of the credential this bot may use under the proxy's name, read now from
 * the vault this Space uses. One it refuses, or one that can never be read again, is to be
 * replaced, but only while the item stays as read here. Not reaching the proxy, or the vault's key
 * for now, throws, so a credential that may still work is never replaced.
 */
async function savedCredentialState(
  ctx: RunContext,
  proxy: CredentialProxyProvider,
): Promise<
  "works" | "paused" | "other" | { replaces: { id: string; ciphertext: string } } | undefined
> {
  const { prisma, secretStore } = ctx.deps;
  const row = await prisma.vaultCredential.findFirst({
    where: { ...(await usableVaultFields(prisma, ctx.run)), name: proxy.credentialName },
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
  try {
    // Read afresh, so a session ended or resumed a moment ago counts, and the commands after
    // this share the answer.
    await credentialProxySession(ctx, proxy, credential, { fresh: true });
    return "works";
  } catch (error) {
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
 * lives in this attempt only: a run that ends first leaves the person to ask again.
 */
export const credentialProxyTools: ToolHandlers = {
  async [CONNECT_CREDENTIAL_PROXY](ctx, call) {
    const { deps, run } = ctx;
    const proxy = ctx.providers.credentialProxy;
    // A runtime can emit a tool it was not offered, and only the owner's own chat is.
    if (!proxy || !ctx.tools.offered.some((tool) => tool.name === CONNECT_CREDENTIAL_PROXY)) {
      return call.finish({ error: CREDENTIAL_PROXY_UNAVAILABLE });
    }
    const state = credentialProxyRunState(ctx);
    // The sign-up and the item it replaces are read together, so a later sign-up never mixes in.
    const started = state.signUp;
    // Let through to wait on a sign-up that has since ended: starting one would skip the hold.
    if (state.waits.delete(call.executionId) && !started) {
      return call.finish({ error: CREDENTIAL_PROXY_WAIT_ENDED });
    }
    if (!started) {
      const saved = await findBotSecret(deps.prisma, run, proxy.credentialName);
      if (saved && "hidden" in saved) return call.finish({ error: HIDDEN_ITEM });
      const savedState = saved ? await savedCredentialState(ctx, proxy) : undefined;
      if (savedState === "other") {
        return call.finish({ error: credentialProxyNameTaken(proxy.credentialName) });
      }
      if (savedState === "works") {
        return call.finish({
          error: credentialProxyAlreadySaved(proxy.displayName, proxy.credentialName),
        });
      }
      if (savedState === "paused") {
        return call.finish({
          error: credentialProxyPaused(proxy.displayName, proxy.credentialName),
        });
      }
      const request = await proxy.signUp({ name: ctx.bot.name }, ctx.context);
      state.signUp = {
        request,
        replaces: typeof savedState === "object" ? savedState.replaces : undefined,
      };
      return call.finish({
        verificationUrl: request.verificationUrl,
        userCode: request.userCode,
        expiresAt: request.expiresAt.toISOString(),
        next: credentialProxySignUpStarted(proxy.displayName),
      });
    }
    const { request: signUp, replaces } = started;
    // Only this sign-up is let go: one another call started meanwhile stays.
    const done = () => {
      if (state.signUp === started) state.signUp = undefined;
    };
    // The text the bot wrote before this call holds the link and code the person needs.
    await publishNarrationBeforeAsk(ctx);
    const shown = ctx.state.reply.narrationSoFar;
    if (
      runPromotesMidTurnNarration(run.trigger) &&
      !(shown.includes(signUp.userCode) && shown.includes(signUp.verificationUrl))
    ) {
      return call.finish({ error: CREDENTIAL_PROXY_CODE_NOT_SHOWN });
    }
    const signal = waitSignal(ctx);
    let credential: string;
    let expiresAt: Date | null;
    try {
      ({ credential, expiresAt } = await signUp.wait(signal));
    } catch (error) {
      ctx.context.signal.throwIfAborted();
      if (error instanceof CredentialProxySignUpEnded) {
        done();
        return call.finish({ error: credentialProxySignUpEnded(proxy.displayName, error.reason) });
      }
      if (signal.aborted) {
        done();
        return call.finish({ error: CREDENTIAL_PROXY_WAIT_STOPPED });
      }
      // Anything else may pass: the sign-up stays, and calling again goes on waiting.
      throw error;
    }
    done();
    addRunSecrets(ctx, commandRedactionForms(credential));
    try {
      await storeBotSecret({
        prisma: deps.prisma,
        secretStore: deps.secretStore,
        scope: run,
        destination: { name: proxy.credentialName, origin: "", auth: { type: "command" } },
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
        return call.finish({
          error: credentialProxyChangedMeanwhile(proxy.displayName, proxy.credentialName),
        });
      }
      if (error instanceof VaultItemRefusedError) return call.finish({ error: error.message });
      throw error;
    }
    return call.finish({
      connected: true,
      saved: proxy.credentialName,
      next: credentialProxyConnected(proxy.displayName, expiresAt),
    });
  },
};
