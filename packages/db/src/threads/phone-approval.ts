import { createHash } from "node:crypto";
import type { MessageBlock } from "@rakazo/contracts";
import {
  APP_USAGE_TODAY,
  DeviceActions,
  PAIRED_DEVICE_KIND,
  PHONE_APP_USAGE_TOOL,
  storedPhoneUsage,
} from "@rakazo/contracts";
import {
  ClientError,
  indistinguishablePhone,
  pairedDeviceName,
  pairedPhoneLabel,
  readablePhoneAlias,
  redactSecrets,
  visiblePhoneLabel,
} from "@rakazo/core";
import { stableJsonValue } from "@rakazo/core/node/approval-effect-key";
import { Prisma } from "../database/client.js";
import {
  JsonColumnMismatchError,
  JsonObject,
  readJsonColumn,
  reportJsonColumnOnce,
} from "../database/json-column.js";
import { ownerChat, ownerChatScope, phoneGrantVersionSql } from "./owner-chat.js";

type Effect = { id: string; kind: string; request: unknown };
type PhoneRow = {
  deviceId: string;
  name: string;
  alias: string | null;
  platform: string;
  revision: string | null;
};
type ApprovalRun = { runId: string; threadId: string; spaceId: string; userId: string };
type Ask = Extract<MessageBlock, { kind: "ask" }>;

function commandFor(effect: Effect) {
  if (effect.kind !== PHONE_APP_USAGE_TOOL) return;
  try {
    return storedPhoneUsage.safeParse(
      readJsonColumn(
        JsonObject,
        effect.request,
        { table: "external_effects", column: "request", id: effect.id },
        "reject",
      ),
    ).data;
  } catch (error) {
    if (!(error instanceof JsonColumnMismatchError)) throw error;
    reportJsonColumnOnce("Cannot identify the phone for this approval", error.row);
    return undefined;
  }
}

// Only this revision goes in the message. A label is private to a live, answerable view.
// Lock the pairing and grant through the decision, including any standing rule write.
export async function phoneApprovalTarget(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  run: ApprovalRun,
  effect: Effect,
  phase: "issue" | "display" | "answer",
  secrets: readonly string[] = [],
) {
  const command = commandFor(effect);
  if (!command) return;
  const deviceId = command.phone;
  const rows = await tx.$queryRaw<PhoneRow[]>`
    SELECT d.id AS "deviceId", d.name, d.alias, d.platform,
        (SELECT ${phoneGrantVersionSql} FROM device_grants g
         JOIN "session" login ON login.id=d."sessionId" AND login."userId"=d."userId"
         WHERE d.id=${deviceId} AND g."deviceId"=d.id AND g.action=${APP_USAGE_TODAY}
          AND login."expiresAt" > (clock_timestamp() AT TIME ZONE 'UTC')
          ${phase === "answer" ? Prisma.sql`FOR SHARE OF g,login` : Prisma.empty}) AS revision
    ${ownerChat}
    JOIN user_devices d ON d."userId"=u.id AND d."revokedAt" IS NULL AND d.kind=${PAIRED_DEVICE_KIND.mobile}
    WHERE r.id=${run.runId} AND r."userId"=${run.userId} AND r."threadId"=${run.threadId} AND r."spaceId"=${run.spaceId}
    ${ownerChatScope(effect.kind)}
    AND r.status=${phase === "issue" ? "running" : "waiting_input"}
    ORDER BY d.id
    ${phase === "answer" ? Prisma.sql`FOR SHARE OF d` : Prisma.empty}
 `;
  const phones = rows.map((row) => ({
    ...row,
    name: pairedDeviceName(row.name),
    alias: readablePhoneAlias(row.alias),
  }));
  const phone = phones.find((p) => p.deviceId === deviceId);
  const platforms: readonly string[] = DeviceActions[APP_USAGE_TODAY].platforms;
  if (
    !phone?.revision ||
    !platforms.includes(phone.platform) ||
    !visiblePhoneLabel(phone.alias ?? phone.name) ||
    indistinguishablePhone(phone, phones)
  )
    return;
  const label = pairedPhoneLabel(phone);
  if (redactSecrets(label, [...secrets, deviceId]) !== label) return;
  const revision = createHash("sha256")
    .update(stableJsonValue([effect.id, effect.kind, effect.request, phone.revision]))
    .digest("hex");
  return { revision, label };
}

/** Legacy cards may contain a pairing id in both the argument lines and the review reason. */
export function phoneApprovalDetail(ask: Ask, effect: Effect) {
  const command = commandFor(effect);
  return ask.detail && command ? redactSecrets(ask.detail, [command.phone]) : undefined;
}

export async function verifyPhoneApproval(
  tx: Prisma.TransactionClient,
  input: {
    answeredByUserId: string;
    threadId: string;
    runId: string;
    spaceId: string;
    phoneReview?: string;
  },
  effect: Effect,
  ask: Ask,
  answer: string,
) {
  if (answer === "deny" || (effect.kind !== PHONE_APP_USAGE_TOOL && !ask.phoneReview)) return;
  const target = await phoneApprovalTarget(
    tx,
    { ...input, userId: input.answeredByUserId },
    effect,
    "answer",
  );
  if (!target || input.phoneReview !== target.revision || ask.phoneReview !== target.revision)
    throw new ClientError("CONFLICT", "Cannot verify this phone. Deny and ask again.");
}
