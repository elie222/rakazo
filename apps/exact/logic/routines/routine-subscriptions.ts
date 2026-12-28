import type { Routine, RoutineEventFilters, RoutineSubscription } from "@rakazo/contracts";
import {
  applyMcpEventFilterEdits,
  buildRoutineSubscriptions,
  legacyRoutineFromSubscriptions,
  RoutineSubscriptionsSchema,
  subscriptionsFromLegacyRoutine,
} from "@rakazo/core/routine-presets";
import type { Result } from "../../app.contract.d.ts";
import { Refusal } from "../api/client.ts";

type Draft = Result<"routineEdit">["draft"];
type External = Draft["external"][number];

export function subscriptionDraft(routine: Routine) {
  const subscriptions = routine.subscriptions ?? subscriptionsFromLegacyRoutine(routine);
  const legacy = legacyRoutineFromSubscriptions(
    subscriptions,
    routine.eventFilters?.watch ?? routine.watch?.filter ?? undefined,
  );
  const external: External[] = [];
  for (const [index, sub] of subscriptions.entries()) {
    if (sub.kind !== "event" && sub.kind !== "app") continue;
    const app = sub.kind === "app" ? sub : null;
    external.push({
      id: index,
      index,
      kind: sub.kind,
      topic: sub.kind === "event" ? sub.topic : "",
      provider: app?.provider ?? "",
      app: app?.app ?? "",
      accountId: app?.accountId ?? "",
      event: app?.event ?? "",
      config: JSON.stringify(app?.config ?? {}),
      edits: [],
      values: Object.entries(app?.config ?? {}).flatMap(([name, value]) =>
        typeof value === "string" || typeof value === "boolean" || typeof value === "number"
          ? [{ name, value: String(value) }]
          : [],
      ),
      filtered: Boolean(sub.contains?.length || sub.where),
    });
  }
  return { legacy, external, original: JSON.stringify(subscriptions) };
}

const problems = {
  topic: "Enter a topic using lowercase letters, numbers, dots, hyphens or underscores.",
  duplicateTopic: "Each Space event topic can only be added once.",
  app: "Connect an account and choose an app event before saving.",
  duplicateApp: "Each app event can only be added once.",
};

/** Keep the editor's original list, including opaque app settings and conditions.
 * A refresh in a different window must never advance this draft's conflict check. */
export function subscriptionsForSave(draft: Draft, filters: RoutineEventFilters) {
  const original = JSON.parse(draft.original) as RoutineSubscription[];
  const external = [];
  for (const item of draft.external) {
    const saved = original[item.index];
    const conditions = {
      ...(saved?.contains ? { contains: saved.contains } : {}),
      ...(saved?.where ? { where: saved.where } : {}),
    };
    if (item.kind === "event") {
      external.push({ topic: item.topic, ...conditions });
    } else {
      const config = applyMcpEventFilterEdits(item.config, item.edits);
      if ("error" in config) throw new Refusal("Check the app event settings.");
      external.push({
        provider: item.provider,
        app: item.app,
        event: item.event,
        accountId: item.accountId,
        config: config.arguments,
        ...conditions,
      });
    }
  }
  const result = buildRoutineSubscriptions(
    {
      webhookEnabled: draft.webhook,
      githubEnabled: draft.github,
      messageProvider: draft.message || null,
      emailSenders: draft.email === "owner" || draft.email === "domain" ? draft.email : null,
    },
    filters,
    external,
  );
  if ("error" in result) throw new Refusal(problems[result.error]);
  const { subscriptions } = result;
  // Parsing normalizes field order. Interleaving older trigger kinds does not change behavior.
  const before = RoutineSubscriptionsSchema.parse(original);
  const unchanged =
    subscriptions.length === before.length &&
    subscriptions.every((next) =>
      before.some((saved) => JSON.stringify(next) === JSON.stringify(saved)),
    );
  return { subscriptions, original, unchanged };
}
