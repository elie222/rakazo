import { randomBytes } from "node:crypto";
import { persistPreparedSecret } from "@rakazo/adapters";
import type { Actor, TextedCodesStatus } from "@rakazo/contracts";
import { TEXTED_CODE_RELAY_CONNECTED_MS, textedCodeConflictCode } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordSecurityEvent, runAsSystem } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { requireIdentityConfirmation } from "../auth/identity-confirmation.js";
import { answerCodeOffer, dropHeldCodes } from "../texted-codes/texted-code-delivery.js";
import { textedCodesOn } from "../texted-codes/texted-code-gates.js";
import { newRelayKeys, TEXTED_CODE_RELAY_KEY_KIND } from "../texted-codes/texted-code-http.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";

async function relayStatus(prisma: PrismaClient, userId: string): Promise<TextedCodesStatus> {
  const relay = await prisma.textedCodeRelay.findUnique({ where: { userId } });
  const active = relay && !relay.revokedAt ? relay : null;
  const senders = await prisma.textedCodeSender.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
    select: { id: true, sender: true, site: true, createdAt: true },
  });
  return {
    paired: Boolean(active),
    enabled: active?.enabled ?? false,
    connected: Boolean(
      active?.lastSeenAt &&
        Date.now() - active.lastSeenAt.getTime() < TEXTED_CODE_RELAY_CONNECTED_MS,
    ),
    lastFillAt: active?.lastFillAt?.toISOString() ?? null,
    senders: senders.map((entry) => ({ ...entry, createdAt: entry.createdAt.toISOString() })),
  };
}

/**
 * The person's texted-code relay: one per account, whatever Space they are in. Pairing shows its
 * key once and replaces any earlier relay, so a lost or copied key is undone by pairing again or
 * disconnecting.
 */
export function textedCodeRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;

  /** A relay switched off, replaced or disconnected leaves no held code behind. */
  const dropCodes = (actor: Actor) => dropHeldCodes(deps, actor.userId);
  /**
   * A relay was switched, replaced or disconnected: a request it holds is answered now, and a
   * retired relay's nonces go, since it can no longer ask and so never clears them itself.
   */
  const relayChanged = async (actor: Actor, retiredRelayId?: string) => {
    if (retiredRelayId)
      await runAsSystem("drop a retired relay's nonces", () =>
        deps.prisma.textedCodeNonce.deleteMany({ where: { relayId: retiredRelayId } }),
      );
    await deps.events.notifyCodeCard?.(actor.userId);
  };
  /** Codes start coming in only while the Labs feature is on. */
  const requireLab = async (actor: Actor) => {
    if (!(await textedCodesOn(deps, deps.prisma, actor.userId)))
      throw new ClientError("FORBIDDEN", "Turn on Texted codes in Labs first");
  };

  return {
    textedCodes: {
      get: authed.textedCodes.get.handler(({ context }) =>
        relayStatus(deps.prisma, context.actor.userId),
      ),
      setEnabled: authed.textedCodes.setEnabled.handler(async ({ context, input }) => {
        const { actor } = context;
        // Turning codes on lets codes through: only after the person confirms it's them.
        if (input.enabled) {
          await requireLab(actor);
          await requireIdentityConfirmation(deps.auth, context);
        }
        const changed = await deps.prisma.textedCodeRelay.updateMany({
          where: { userId: actor.userId, revokedAt: null },
          data: { enabled: input.enabled },
        });
        if (!changed.count) throw new ClientError("NOT_FOUND", "No relay is paired");
        await relayChanged(actor);
        const dropped = input.enabled ? 0 : await dropCodes(actor);
        await recordSecurityEvent({
          type: "texted_code.relay.enabled_changed",
          userId: actor.userId,
          spaceId: actor.spaceId,
          metadata: { enabled: input.enabled, dropped },
        });
        return relayStatus(deps.prisma, actor.userId);
      }),
      createPairing: authed.textedCodes.createPairing.handler(async ({ context }) => {
        const { actor } = context;
        await requireLab(actor);
        await requireIdentityConfirmation(deps.auth, context);
        // The pairing string is split on its dots, so the id has none.
        const relayId = `tcr_${randomBytes(16).toString("base64url")}`;
        const keys = newRelayKeys(relayId);
        const stored = await deps.secrets.put(keys.secret, {
          operationId: "textedCodes.createPairing",
          traceId: "textedCodes.createPairing",
          spaceId: actor.spaceId,
          userId: actor.userId,
          signal: context.signal ?? new AbortController().signal,
        });
        const retired = await persistPreparedSecret(deps.prisma, deps.secrets, stored, () =>
          deps.prisma.$transaction(async (tx) => {
            const previous = await tx.textedCodeRelay.findUnique({
              where: { userId: actor.userId },
            });
            if (previous) {
              await tx.secret.deleteMany({
                where: {
                  id: previous.keySecretId,
                  userId: actor.userId,
                  kind: TEXTED_CODE_RELAY_KEY_KIND,
                },
              });
              await tx.textedCodeRelay.delete({ where: { id: previous.id } });
            }
            await tx.secret.create({
              data: {
                id: stored.id,
                userId: actor.userId,
                spaceId: null,
                kind: TEXTED_CODE_RELAY_KEY_KIND,
                ciphertext: stored.ciphertext,
              },
            });
            await tx.textedCodeRelay.create({
              data: { id: relayId, userId: actor.userId, keySecretId: stored.id },
            });
            return previous?.id;
          }),
        );
        await relayChanged(actor, retired);
        // A new pairing replaces the old relay, and with it every code the old one held.
        await dropCodes(actor);
        await recordSecurityEvent({
          type: "texted_code.relay.paired",
          userId: actor.userId,
          spaceId: actor.spaceId,
        });
        // A pairing made without the person would let someone else's relay send in codes.
        await bestEffort(
          "texted code pairing notification",
          deps.notifications?.send(
            {
              kind: "help",
              title: "Texted codes set up",
              body: "A device can now send codes texted to you into your chats. Not you? Disconnect it in Settings.",
              botId: "",
              threadId: "texted-codes",
            },
            {
              operationId: "notify",
              traceId: "textedCodes.createPairing",
              spaceId: actor.spaceId,
              userId: actor.userId,
              signal: new AbortController().signal,
            },
          ),
        );
        return { pairing: keys.pairing };
      }),
      disconnect: authed.textedCodes.disconnect.handler(async ({ context }) => {
        const { actor } = context;
        const revoked = await deps.prisma.$transaction(async (tx) => {
          const relay = await tx.textedCodeRelay.findUnique({ where: { userId: actor.userId } });
          if (!relay || relay.revokedAt) return undefined;
          // Disconnected means not set up: the next relay starts with no remembered senders.
          await tx.textedCodeRelay.update({
            where: { id: relay.id },
            data: { revokedAt: new Date(), lastFillAt: null },
          });
          await tx.textedCodeSender.deleteMany({ where: { userId: actor.userId } });
          await tx.secret.deleteMany({
            where: {
              id: relay.keySecretId,
              userId: actor.userId,
              kind: TEXTED_CODE_RELAY_KEY_KIND,
            },
          });
          return relay.id;
        });
        if (revoked) {
          await relayChanged(actor, revoked);
          await dropCodes(actor);
          await recordSecurityEvent({
            type: "texted_code.relay.disconnected",
            userId: actor.userId,
            spaceId: actor.spaceId,
          });
        }
        return relayStatus(deps.prisma, actor.userId);
      }),
      removeSender: authed.textedCodes.removeSender.handler(async ({ context, input }) => {
        const { actor } = context;
        const removed = await deps.prisma.textedCodeSender.deleteMany({
          where: { id: input.id, userId: actor.userId },
        });
        if (removed.count)
          await recordSecurityEvent({
            type: "texted_code.sender.removed",
            userId: actor.userId,
            spaceId: actor.spaceId,
          });
        return relayStatus(deps.prisma, actor.userId);
      }),
      answerOffer: authed.textedCodes.answerOffer.handler(async ({ context, input }) => {
        const target = await resolveThreadTarget(deps.prisma, context.actor, input);
        const answered = await answerCodeOffer(deps, context.actor, {
          threadId: target.threadId,
          runId: input.runId,
          messageId: input.messageId,
          use: input.use,
        });
        if (answered !== true)
          throw new ClientError(
            "CONFLICT",
            "This card is no longer waiting for a code",
            textedCodeConflictCode(answered),
          );
        return { ok: true as const };
      }),
    },
  };
}
