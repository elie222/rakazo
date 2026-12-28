import { createHash } from "node:crypto";
import type { AppTriggerProvider, NormalizedAppTriggerEvent } from "@rakazo/adapter-kit";

export type VerifyWebhookInput = Parameters<AppTriggerProvider["verifyAndParseWebhook"]>[0];
export type StoredTriggerAccount = Awaited<ReturnType<VerifyWebhookInput["loadAccounts"]>>[number];

export function sanitizeCatalogText(value: string | undefined, max = 160): string | undefined {
  const cleaned = value?.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

export function extractScalarFields(payload: Record<string, unknown>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === "string" && value.length > 0 && value.length <= 512) {
      fields[key] = value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      fields[key] = String(value);
    }
  }
  return fields;
}

export function buildSummaryText(eventSlug: string, fields: Record<string, string>): string {
  const lines = [`Event: ${eventSlug}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value && lines.length < 10) {
      lines.push(`${key}: ${value}`);
    }
  }
  return lines.join("\n");
}

export function deliveryIdOrHash(deliveryId: string | undefined, rawBody: string): string {
  return deliveryId || createHash("sha256").update(rawBody).digest("hex");
}

export function buildDeliveryEvents(input: {
  provider: string;
  app: string;
  event: string;
  deliveryId: string;
  accounts: readonly StoredTriggerAccount[];
  fields: NormalizedAppTriggerEvent["fields"];
  payload: Record<string, unknown>;
  summaryText: string;
}): NormalizedAppTriggerEvent[] {
  return input.accounts.map((account) => ({
    provider: input.provider,
    app: input.app,
    event: input.event,
    accountId: account.accountId,
    spaceId: account.spaceId,
    userId: account.userId,
    idempotencyKey: account.configHash
      ? `${input.provider}:${input.deliveryId}:${account.accountId}:${account.configHash}`
      : `${input.provider}:${input.deliveryId}:${account.accountId}`,
    ...(account.configHash !== undefined ? { configHash: account.configHash } : {}),
    fields: input.fields,
    payload: input.payload,
    summaryText: input.summaryText,
  }));
}
