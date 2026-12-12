import { runAsTenant } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { agentCli } from "../../../cli-models/agent-clis.js";
import type { PiOAuthHandoffStore } from "./pi-oauth.js";
import type { RowRef } from "./pi-oauth-rows.js";
import { rowOf } from "./pi-oauth-rows.js";

export const cliSignInTopic = (id: string) => `model-cli-login:${id}`;

/** Deliver the answer to the process running the CLI. The notification carries no credentials. */
export async function sendCliSignInCode(store: PiOAuthHandoffStore, ref: RowRef, code: string) {
  if (!store.realtime) return false;
  const bus = store.realtime;
  const where = { ...rowOf(ref), status: "pending", leaseExpiresAt: { gt: new Date() } };
  return runAsTenant(ref, async () => {
    const row = await store.prisma.modelOAuthSession.findFirst({
      where,
      select: { provider: true, ciphertext: true },
    });
    if (!row || !agentCli(row.provider)?.signInOwner) return false;
    if (!row.ciphertext) {
      const { ciphertext } = await store.secrets.put(
        code,
        {
          userId: ref.userId,
          spaceId: ref.spaceId,
          operationId: "model.cli.sign-in",
          traceId: "model.cli.sign-in",
          signal: new AbortController().signal,
        },
        { recordId: ref.id, ephemeral: true },
      );
      const saved = await store.prisma.modelOAuthSession.updateMany({
        where: { ...where, ciphertext: null },
        data: { ciphertext },
      });
      if (!saved.count) {
        const pending = await store.prisma.modelOAuthSession.findFirst({
          where: { ...where, ciphertext: { not: null } },
          select: { id: true },
        });
        if (!pending) return false;
      }
    }
    await bestEffort("notify the CLI sign-in owner", bus.publish(cliSignInTopic(ref.id), ""));
    return true;
  });
}

export async function readCliSignInCode(store: PiOAuthHandoffStore, ref: RowRef) {
  const row = await runAsTenant(ref, () =>
    store.prisma.modelOAuthSession.findFirst({
      where: { ...rowOf(ref), status: "pending", leaseExpiresAt: { gt: new Date() } },
      select: { ciphertext: true },
    }),
  );
  return row?.ciphertext ? store.secrets.load(row.ciphertext, ref.id) : undefined;
}
