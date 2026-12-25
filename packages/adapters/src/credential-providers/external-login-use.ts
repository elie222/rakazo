import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { SecretStore } from "@rakazo/adapter-kit";
import type { ExternalLoginReference, ProviderCatalogItem } from "@rakazo/contracts";
import {
  ProviderCatalogItem as ProviderCatalogItemSchema,
  ProviderSharing,
  parseExternalLoginReference,
} from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { recordSecurityEvent, settingsTarget } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import { detectPurchase } from "../payments/purchase-gate.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { isSubagentToolExecution } from "../runs/lifecycle/run-effects.js";
import { auditToolCall } from "../runs/tools/run-tool-audit.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import type { ToolRequest } from "../runs/tools/run-tool-request.js";
import type { BotSecretScope } from "../secrets/bot-secrets.js";
import { findBotSecret, findRunLogin, VaultItemRefusedError } from "../secrets/bot-secrets.js";
import { openVaultValue } from "../secrets/vault/vault-values.js";
import type { ProviderStoreDeps, StoredConnection } from "./credential-provider-store.js";
import {
  credentialProviderAuth,
  loadCatalog,
  loadConnection,
} from "./credential-provider-store.js";
import {
  CredentialProviderError,
  callCredentialProvider,
  credentialProviderOriginsFor,
} from "./external-credentials.js";
import {
  HELPER_CANNOT_FILL,
  NO_AUTHENTICATOR_KEY,
  ONE_LOGIN_PER_CALL,
  PROVIDER_FILL_FAILED,
  SIGN_IN_AND_BUY,
  SIGN_IN_AND_PAY_APART,
} from "./external-login.prompt.js";
import type {
  ProviderCode,
  ProviderCodeAnswer,
  ProviderFill,
  ProviderFillAnswer,
} from "./external-login-value.js";
import { isExternalLoginValueText } from "./external-login-value.js";

/**
 * When a saved login whose values live with an external credential provider may fill, and the
 * fill itself. Every check runs before the call is gated and again at the fill: the person's own
 * connection, still allowed, and the bot itself rather than a helper. Otherwise the call is gated
 * like any other browser_act call, as a vault login's is.
 */

/**
 * A value-free record of a provider fill, or of why it was refused before the gate or at the fill. Only a
 * value handed to the page browser is a revealed credential; a refusal is a denied tool call.
 */
function fillEvent(
  ctx: RunContext,
  where: {
    stage: "prepare" | "fill";
    connectionId: string | undefined;
    site: string;
    /** An authenticator code rather than the login's fields. */
    code?: boolean;
  },
  result: string,
) {
  if (result !== "provided")
    return auditToolCall(ctx, "browser_act", "denied", {
      reason: `credential_provider_${result}`,
      stage: where.stage,
      ...(where.code && { code: true }),
      connectionId: where.connectionId ?? null,
      site: where.site,
    });
  return recordSecurityEvent({
    type: "credential.revealed",
    userId: ctx.run.userId,
    spaceId: ctx.run.spaceId,
    metadata: {
      procedure: "browser_act",
      kind: where.code ? "credential_provider_code" : "credential_provider_fill",
      stage: where.stage,
      runId: ctx.run.id,
      botId: ctx.bot.id,
      connectionId: where.connectionId ?? null,
      site: where.site,
      result,
    },
  });
}

function storeDeps(ctx: RunContext): ProviderStoreDeps {
  return { prisma: ctx.deps.prisma, secretStore: ctx.deps.secretStore };
}

type Refusal = { error: string; result: string };

/** The provider auth authorized for this run, or why this login cannot be filled. */
async function providerFillAccess(
  ctx: RunContext,
  reference: ExternalLoginReference,
  executionId: string,
): Promise<
  | Refusal
  | {
      connection: StoredConnection;
      auth: NonNullable<ReturnType<typeof credentialProviderAuth>>;
      collection: boolean;
    }
> {
  const { run } = ctx;
  const connection = await loadConnection(storeDeps(ctx), run.userId, reference.connection);
  const refuse = (result: string, error = PROVIDER_FILL_FAILED) => ({ error, result });
  const auth = connection && credentialProviderAuth(connection);
  if (!connection || !auth || !credentialProviderOriginsFor(run.userId).includes(connection.origin))
    return refuse("not_connected");
  if (isSubagentToolExecution(executionId)) return refuse("helper", HELPER_CANNOT_FILL);
  const sharing = (await loadCatalog(storeDeps(ctx), run.userId, connection))?.sharing;
  if (
    sharing &&
    ("choices" in sharing ||
      (sharing.bots !== "any" && !sharing.bots.includes(ctx.bot.id)) ||
      (await settingsTarget(ctx.deps.prisma, run, "credentials")) !== "account")
  )
    return refuse("not_allowed");
  return { connection, auth, collection: Boolean(sharing) };
}

type ReaderDeps = { prisma: PrismaClient; secretStore: Pick<SecretStore, "load"> };

/**
 * The login saved under this name when its value is a provider reference (undefined when that
 * reference no longer parses), read as the vault reads it, so a value under a vault key is seen
 * too. A login saved at something that is not a site, or before today's rules, is never one.
 */
async function providerLoginRow(deps: ReaderDeps, scope: BotSecretScope, name: string) {
  const found = await findBotSecret(deps.prisma, scope, name).catch((error: unknown) => {
    if (error instanceof VaultItemRefusedError) return undefined;
    throw error;
  });
  if (!found || "hidden" in found || found.destination.auth.type !== "login") return undefined;
  const row = await deps.prisma.vaultCredential.findUnique({ where: { id: found.id } });
  if (!row) return undefined;
  const plaintext = await openVaultValue(deps.prisma, deps.secretStore, row);
  if (!isExternalLoginValueText(plaintext)) return undefined;
  return { row, reference: parseExternalLoginReference(plaintext) };
}

/**
 * The provider login a vault name holds for this run, read as the fill reads it: a login only this
 * run has comes first and is never a provider login.
 */
async function providerLoginNamed(
  deps: ReaderDeps,
  scope: BotSecretScope,
  runId: string,
  name: string,
) {
  if (await findRunLogin(deps.prisma, deps.secretStore, scope, runId, name)) return undefined;
  return providerLoginRow(deps, scope, name);
}

/**
 * The saved logins a browser_act call fills, trimmed as browser_act reads them, and whether it
 * types each one's authenticator code (fill_code with secret).
 */
function filledLogins(actions: unknown): Map<string, { code: boolean }> {
  const logins = new Map<string, { code: boolean }>();
  for (const raw of Array.isArray(actions) ? actions : []) {
    const step = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const name = typeof step.secret === "string" ? step.secret.trim() : "";
    if (!name || (step.kind !== "fill_secret" && step.kind !== "fill_code")) continue;
    logins.set(name, { code: Boolean(logins.get(name)?.code) || step.kind === "fill_code" });
  }
  return logins;
}

/**
 * Runs right after the saved-card step of a browser_act call: a call that fills a provider login is
 * refused before it is gated when it could not fill. One that may goes on as any other call.
 */
export async function externalLoginUseRefusal(
  ctx: RunContext,
  request: ToolRequest,
  args: Record<string, unknown>,
): Promise<{ error: string } | undefined> {
  // Nothing to check where the deployment names no provider for this person: a provider login
  // there fails closed at the fill.
  if (request.name !== "browser_act" || !credentialProviderOriginsFor(ctx.run.userId).length)
    return undefined;
  const found = [];
  for (const [name, { code }] of filledLogins(args.actions)) {
    const login = await providerLoginNamed(ctx.deps, ctx.run, ctx.run.id, name);
    if (login) found.push({ code, ...login });
  }
  if (found.length === 0) return undefined;
  const [{ code, row, reference }] = found as [(typeof found)[number]];
  const refuse = async (result: string, error: string) => {
    await fillEvent(
      ctx,
      { stage: "prepare", connectionId: reference?.connection, site: row.origin, code },
      result,
    );
    return { error };
  };
  if (found.length > 1) return refuse("several_logins", ONE_LOGIN_PER_CALL);
  if (!reference) return refuse("invalid", PROVIDER_FILL_FAILED);
  if (code && !reference.code) return refuse("no_code", NO_AUTHENTICATOR_KEY);
  if (request.cardUse) return refuse("with_card", SIGN_IN_AND_PAY_APART);
  if (
    args.purchaseApproval !== undefined ||
    (await detectPurchase(ctx, request.name, { ...args, purchaseApproval: undefined }))
  )
    return refuse("with_purchase", SIGN_IN_AND_BUY);
  const access = await providerFillAccess(ctx, reference, request.executionId);
  return "error" in access ? refuse(access.result, access.error) : undefined;
}

// One provider request per login and site in a browser_act call: its steps there share the answer.
const perCall = new WeakMap<ToolCall, Map<string, Promise<ProviderFillAnswer>>>();

/**
 * The provider fill for one tool call, which the page tool hands to the saved-login fill. Every
 * check of `externalLoginUseRefusal` runs again.
 */
export function providerFillFor(ctx: RunContext, call: ToolCall): ProviderFill {
  return ({ name, origin, reference }) => {
    const memo = perCall.get(call) ?? new Map<string, Promise<ProviderFillAnswer>>();
    perCall.set(call, memo);
    const key = `${name}\n${origin}`;
    let pending = memo.get(key);
    if (!pending) {
      pending = loadProviderLogin({ ctx, call }, origin, reference).catch((error: unknown) => {
        getLogger().warn("provider login could not be filled", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { error: PROVIDER_FILL_FAILED };
      });
      memo.set(key, pending);
    }
    return pending;
  };
}

const FillPayload = z.object({
  fields: z
    .array(
      z.object({ label: z.string(), value: z.string().max(4096), hidden: z.boolean() }).strict(),
    )
    .min(1)
    .max(8),
  itemId: z.string(),
  origin: z.string(),
  requestId: z.string(),
});

const CodePayload = z.object({
  code: z.string().regex(/^[0-9]{6,8}$/),
  validUntil: z.number().int().positive(),
  itemId: z.string(),
  origin: z.string(),
  requestId: z.string(),
});

type ProviderAsk<T> = {
  path: "/v1/fill" | "/v1/code";
  kind: "fill" | "code";
  schema: z.ZodType<T>;
  /** Whether the answer is exactly what was asked for; anything else is a mismatch. */
  matches: (answer: T, requestId: string) => boolean;
};

/** One provider request for a login in a tool call, after every check of externalLoginUseRefusal again. */
type FillAt = { ctx: RunContext; call: ToolCall };

async function askProvider<T>(
  { ctx, call }: FillAt,
  origin: string,
  reference: ExternalLoginReference,
  ask: ProviderAsk<T>,
): Promise<{ answer: T } | { error: string }> {
  const { run, bot } = ctx;
  const code = ask.kind === "code";
  const event = (result: string) =>
    fillEvent(
      ctx,
      { stage: "fill", connectionId: reference.connection, site: origin, code },
      result,
    );
  // A purchase the gate found after the call was prepared never rides on a sign-in.
  if (call.args.purchaseApproval !== undefined) {
    await event("with_purchase");
    return { error: SIGN_IN_AND_BUY };
  }
  const access = async () => {
    const result = await providerFillAccess(ctx, reference, call.executionId);
    if ("error" in result) await event(result.result);
    return result;
  };
  const before = await access();
  if ("error" in before) return { error: before.error };
  const requestId = randomBytes(16).toString("base64url");
  let answer: T;
  try {
    if (before.auth.provider) {
      const result = await before.auth.provider.read(
        before.auth.access,
        { kind: ask.kind, itemId: reference.item, origin },
        ctx.context.signal,
      );
      answer = ask.schema.parse({ ...result, itemId: reference.item, origin, requestId });
    } else {
      const { key } = before.auth;
      const opened = await callCredentialProvider(
        {
          connectionId: before.connection.id,
          userId: run.userId,
          origin: before.connection.origin,
          key,
        },
        {
          method: "POST",
          path: ask.path,
          body: JSON.stringify({
            requestId,
            userId: run.userId,
            botId: bot.id,
            runId: run.id,
            itemId: reference.item,
            origin,
          }),
          payload: { kind: ask.kind, itemId: reference.item, origin },
        },
        { signal: ctx.context.signal, collection: before.collection },
      );
      answer = ask.schema.parse(JSON.parse(opened ?? ""));
    }
  } catch (error) {
    ctx.context.signal.throwIfAborted();
    await event(error instanceof CredentialProviderError ? error.reason : "invalid");
    return { error: PROVIDER_FILL_FAILED };
  }
  if (!ask.matches(answer, requestId)) {
    await event("mismatch");
    return { error: PROVIDER_FILL_FAILED };
  }
  // A disconnect or a new pairing invalidates even an answer already in flight.
  const after = await access();
  if ("error" in after) return { error: after.error };
  if (
    before.connection.origin !== after.connection.origin ||
    !isDeepStrictEqual(before.auth, after.auth)
  ) {
    await event("not_connected");
    return { error: PROVIDER_FILL_FAILED };
  }
  // Handed to the page browser, which types it only into the saved site's page.
  await event("provided");
  return { answer };
}

function loadProviderLogin(
  at: FillAt,
  origin: string,
  reference: ExternalLoginReference,
): Promise<ProviderFillAnswer> {
  // Exactly the item, site and request asked for, with the fields the person saved.
  // Labels exactly as saved: a reference never holds two that differ only in case.
  const expected = reference.fields.map((field) => `${field.label}\n${field.hidden}`).sort();
  return askProvider(at, origin, reference, {
    path: "/v1/fill",
    kind: "fill",
    schema: FillPayload,
    matches: (answer, requestId) =>
      answer.itemId === reference.item &&
      answer.origin === origin &&
      answer.requestId === requestId &&
      isDeepStrictEqual(
        expected,
        answer.fields.map((field) => `${field.label}\n${field.hidden}`).sort(),
      ) &&
      answer.fields.every((field) => field.value.length > 0),
  }).then((got) => ("error" in got ? got : { fields: got.answer.fields }));
}

/**
 * The provider code for one tool call, which the page tool hands to the saved-login code fill.
 * The provider makes the code from the key it keeps; the checks are those of a fill.
 */
export function providerCodeFor(ctx: RunContext, call: ToolCall): ProviderCode {
  return ({ origin, reference }) =>
    askProvider({ ctx, call }, origin, reference, {
      path: "/v1/code",
      kind: "code",
      schema: CodePayload,
      // A code already past its time is not typed; the caller checks again just before typing.
      matches: (answer, requestId) =>
        answer.itemId === reference.item &&
        answer.origin === origin &&
        answer.requestId === requestId &&
        answer.validUntil > Date.now(),
    })
      .then(
        (got): ProviderCodeAnswer =>
          "error" in got ? got : { code: got.answer.code, validUntil: got.answer.validUntil },
      )
      .catch((error: unknown) => {
        getLogger().warn("provider login code could not be loaded", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { error: PROVIDER_FILL_FAILED };
      });
}

/** The provider login saved under this name in the scope's vault, with its reference. */
export async function findProviderLogin(deps: ReaderDeps, scope: BotSecretScope, name: string) {
  const login = await providerLoginRow(deps, scope, name);
  return login?.reference ? { row: login.row, reference: login.reference } : undefined;
}

const CatalogAnswer = z.object({
  items: z.array(z.unknown()).max(500),
  saves: z.literal(true).optional(),
  sharing: ProviderSharing.optional(),
});

/**
 * The usable items of a provider's catalog payload, and whether it takes new logins; throws when
 * the payload is not a catalog. An item that breaks the rules, such as two field labels that
 * differ only in case, is left out.
 */
export function parseProviderCatalog(plaintext: string | undefined): {
  items: ProviderCatalogItem[];
  saves: boolean;
  sharing?: ProviderSharing;
} {
  const answer = CatalogAnswer.parse(JSON.parse(plaintext ?? ""));
  const items = answer.items.flatMap((item) => {
    const parsed = ProviderCatalogItemSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
  if (answer.sharing) {
    if (answer.saves || ("choices" in answer.sharing && answer.items.length))
      throw new CredentialProviderError("invalid");
    return { items, saves: false, sharing: answer.sharing };
  }
  return { items, saves: answer.saves === true };
}
