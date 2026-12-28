import type {
  Routine,
  RoutineEventFilters,
  RoutineEventWhere,
  RoutineSubscription,
} from "@rakazo/contracts";
import {
  AppTriggerRoutineSubscriptionSchema,
  appTriggerConfigHash,
  SpaceEventTopicSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/contracts";

export type SpaceEventDraft = {
  topic: string;
  contains?: string[];
  where?: RoutineEventWhere;
};

export type AppTriggerDraft = {
  provider: string;
  app: string;
  event: string;
  accountId: string;
  config?: Record<string, unknown>;
  contains?: string[];
  where?: RoutineEventWhere;
};

/** Keep external subscriptions in the same order as the draft. Changing that order
 * counts as changing the creator's triggers on the server. */
export function buildRoutineSubscriptions(
  draft: Pick<Routine, "webhookEnabled" | "githubEnabled" | "messageProvider" | "emailSenders">,
  eventFilters: RoutineEventFilters,
  external: (SpaceEventDraft | AppTriggerDraft)[],
):
  | { subscriptions: RoutineSubscription[] }
  | { error: "topic" | "duplicateTopic" | "app" | "duplicateApp" } {
  const subscriptions = subscriptionsFromLegacyRoutine({
    webhookEnabled: draft.webhookEnabled,
    githubEnabled: draft.githubEnabled,
    messageProvider: draft.messageProvider,
    emailSenders: draft.emailSenders,
    eventFilters,
  });
  const topics = new Set<string>();
  const apps = new Set<string>();
  for (const item of external) {
    const conditions = {
      ...(item.contains?.length ? { contains: item.contains } : {}),
      ...(item.where && Object.keys(item.where).length ? { where: item.where } : {}),
    };
    if ("topic" in item) {
      const parsed = SpaceEventTopicSchema.safeParse(item.topic);
      if (!parsed.success) return { error: "topic" };
      if (topics.has(parsed.data)) return { error: "duplicateTopic" };
      topics.add(parsed.data);
      subscriptions.push({ kind: "event", topic: parsed.data, ...conditions });
      continue;
    }
    const parsed = AppTriggerRoutineSubscriptionSchema.safeParse({
      kind: "app",
      provider: item.provider,
      app: item.app,
      event: item.event,
      accountId: item.accountId,
      ...(item.config && Object.keys(item.config).length ? { config: item.config } : {}),
      ...conditions,
    });
    if (!parsed.success) return { error: "app" };
    const { provider, app, event, accountId, config } = parsed.data;
    const key = JSON.stringify([provider, app, event, accountId, appTriggerConfigHash(config)]);
    if (apps.has(key)) return { error: "duplicateApp" };
    apps.add(key);
    subscriptions.push(parsed.data);
  }
  return { subscriptions };
}

type ConfigSchemaField = {
  name: string;
  label: string;
  type: string;
  description?: string;
  required: boolean;
};

function humanizeFieldName(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase() : name;
}

export function triggerConfigFields(
  schema: Record<string, unknown> | undefined,
): ConfigSchemaField[] {
  if (!schema || typeof schema !== "object") return [];
  const rawProps = schema.properties;
  if (!rawProps || typeof rawProps !== "object" || Array.isArray(rawProps)) return [];
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const fields: ConfigSchemaField[] = [];
  for (const [name, rawDef] of Object.entries(rawProps as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const type = typeof def.type === "string" ? def.type : "string";
    if (type === "object" || type === "array") continue;
    fields.push({
      name,
      label:
        typeof def.title === "string" && def.title.trim()
          ? def.title.trim()
          : humanizeFieldName(name),
      type,
      description:
        typeof def.description === "string" && def.description.trim()
          ? def.description.trim()
          : undefined,
      required: required.has(name),
    });
  }
  return fields.sort((a, b) => Number(b.required) - Number(a.required));
}
