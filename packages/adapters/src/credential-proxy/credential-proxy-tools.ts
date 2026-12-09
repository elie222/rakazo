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
import {
  findBotSecret,
  HIDDEN_ITEM,
  isSecretAlreadySaved,
  storeBotSecret,
  VaultItemRefusedError,
} from "../secrets/bot-secrets.js";
import { commandRedactionForms } from "../secrets/vault/vault-redaction.js";
import { isUnreadableVaultValue, openVaultValue } from "../secrets/vault/vault-values.js";
import {
  CREDENTIAL_PROXY_CODE_NOT_SHOWN,
  CREDENTIAL_PROXY_UNAVAILABLE,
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
import { credentialProxyRunState } from "./credential-proxy-shell.js";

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
 */
export async function credentialProxySignUpHeld(ctx: RunContext, toolName: string) {
  return (
    toolName === CONNECT_CREDENTIAL_PROXY &&
    !ctx.state.credentialProxy?.signUp &&
    (await isRunTainted(ctx))
  );
}

/**
 * What the proxy makes of the credential saved in this item. One it refuses, or one that can never
 * be read again, is to be replaced, but only while the item stays as read here. Not reaching the
 * proxy, or the vault's key for now, throws, so a credential that may still work is never replaced.
 */
async function savedCredentialState(
  ctx: RunContext,
  proxy: CredentialProxyProvider,
  id: string,
): Promise<"works" | "paused" | { replaces: { id: string; ciphertext: string } } | undefined> {
  const row = await ctx.deps.prisma.vaultCredential.findUnique({ where: { id } });
  if (!row) return undefined;
  const replace = { replaces: { id: row.id, ciphertext: row.ciphertext } };
  let credential: string;
  try {
    credential = await openVaultValue(ctx.deps.prisma, ctx.deps.secretStore, row);
  } catch (error) {
    if (isUnreadableVaultValue(error)) return replace;
    throw error;
  }
  addRunSecrets(ctx, commandRedactionForms(credential));
  try {
    // Read afresh, not from the commands' shared read, so a session ended a moment ago counts.
    await proxy.session(credential, ctx.context);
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
    const signUp = state.signUp;
    if (!signUp) {
      const saved = await findBotSecret(deps.prisma, run, proxy.credentialName);
      if (saved && "hidden" in saved) return call.finish({ error: HIDDEN_ITEM });
      if (saved && saved.destination.auth.type !== "command") {
        return call.finish({ error: credentialProxyNameTaken(proxy.credentialName) });
      }
      const savedState = saved ? await savedCredentialState(ctx, proxy, saved.id) : undefined;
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
      state.signUp = await proxy.signUp({ name: ctx.bot.name }, ctx.context);
      state.replaces = typeof savedState === "object" ? savedState.replaces : undefined;
      return call.finish({
        verificationUrl: state.signUp.verificationUrl,
        userCode: state.signUp.userCode,
        expiresAt: state.signUp.expiresAt.toISOString(),
        next: credentialProxySignUpStarted(proxy.displayName),
      });
    }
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
        state.signUp = undefined;
        return call.finish({ error: credentialProxySignUpEnded(proxy.displayName, error.reason) });
      }
      if (signal.aborted) {
        state.signUp = undefined;
        return call.finish({ error: CREDENTIAL_PROXY_WAIT_STOPPED });
      }
      // Anything else may pass: the sign-up stays, and calling again goes on waiting.
      throw error;
    }
    state.signUp = undefined;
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
        createOnly: !state.replaces,
        unchanged: state.replaces,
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
