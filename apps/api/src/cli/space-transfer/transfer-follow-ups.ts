import { RoutineSubscriptionsSchema } from "@rakazo/contracts";
import type { PoolClient } from "@rakazo/db";
import type { FollowUps } from "./transfer-bundle.js";
import type { Row, TransferScope } from "./transfer-selection.js";
import { quote } from "./transfer-selection.js";
import { isSkipped, TABLE_PLANS } from "./transfer-tables.js";

const text = (value: unknown) => (value === null || value === undefined ? "" : String(value));

/**
 * What an operator finishes by hand after the move: things outside both installs that still
 * point at the source, and values the destination derives from its own secrets.
 */
export class FollowUpCollector {
  private readonly items = new Map<string, string[]>();
  private readonly tallies = new Map<string, Map<string, number>>();

  constructor(private readonly scope: TransferScope) {}

  private note(heading: string, item: string) {
    this.items.set(heading, [...(this.items.get(heading) ?? []), item]);
  }

  private tally(heading: string, key: string) {
    const counts = this.tallies.get(heading) ?? new Map<string, number>();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    this.tallies.set(heading, counts);
  }

  add(table: string, row: Row) {
    switch (table) {
      case "messaging_installations":
        this.note(
          "Messaging installs: reinstall the app or move its event URL to the destination",
          `${text(row.provider)} "${text(row.workspaceName)}" (${text(row.id)})`,
        );
        break;
      case "messaging_identities":
        this.note(
          "Messaging addresses: their inbound messages reach the source until moved",
          `${text(row.provider)} ${text(row.address)}`,
        );
        break;
      case "bot_email_addresses":
        this.note(
          "Bot email addresses: inbound mail reaches the source until the mail domain moves",
          text(row.name),
        );
        break;
      case "task_callbacks":
        this.tally(
          "Task callbacks: signed with a secret derived from ENCRYPTION_KEY, so callers need the new one",
          "callbacks",
        );
        break;
      case "bots":
        if (row.webhookSecretId)
          this.note(
            "Bot webhooks: callers move to the destination's address (the key is kept)",
            text(row.id),
          );
        break;
      case "routines":
        if (
          RoutineSubscriptionsSchema.safeParse(row.subscriptions).data?.some(
            (sub) => sub.kind === "webhook" || sub.kind === "git",
          )
        )
          this.note(
            "Routine triggers: webhook and repository events must point at the destination",
            text(row.id),
          );
        break;
      case "connections":
        this.tally(
          "Connections, kept as they are; a connector whose accounts are keyed by ENCRYPTION_KEY needs reconnecting",
          text(row.connectorId) || text(row.provider),
        );
        break;
      case "computers":
        this.tally(
          "Computers, kept with their provider handle",
          `${text(row.kind)} ${text(row.state)}${row.providerRef ? "" : " (not provisioned)"}`,
        );
        break;
      case "pages":
        if (row.shareTokenHash)
          this.tally(
            "Public page links: shared links now open on the destination's domain",
            "pages",
          );
        break;
      case "meeting_calendar_connections":
        this.tally(
          "Calendar connections: the provider's notifications still go to the source",
          text(row.provider),
        );
        break;
      case "cloud_agents":
        this.tally(
          "Cloud agents: the destination polls them with its own provider settings",
          text(row.status),
        );
        break;
      case "runs":
        if (row.status === "waiting_input" || row.status === "waiting_takeover")
          this.tally("Runs waiting on a person, carried as they are", text(row.status));
        break;
      case "account":
        if (row.accessToken || row.refreshToken || row.idToken)
          this.tally(
            "Sign-in providers: their tokens were cleared and refresh at next sign-in",
            text(row.providerId),
          );
        break;
      case "user":
        if (!this.scope.userIds.includes(String(row.id)))
          this.note(
            "People who are not members but wrote something that moves: copied without sign-in",
            text(row.id),
          );
        break;
    }
  }

  missingFiles(keys: readonly string[]) {
    for (const key of keys)
      this.note("Stored files the source no longer has: their rows move without them", key);
  }

  keptOrganizations(ids: readonly string[]) {
    for (const id of ids)
      this.note(
        "Organizations `delete-source` keeps on the source, because its billing records name them",
        id,
      );
  }

  /** Counts rows of the moving Spaces and members that tables left behind hold. */
  async leftBehind(client: PoolClient) {
    for (const [table, plan] of Object.entries(TABLE_PLANS)) {
      if (!isSkipped(plan) || !plan.count) continue;
      const { rows } = await client.query<{ count: string }>(
        `WITH transfer_params AS (SELECT $1::text[] AS a, $2::text[] AS b, $3::text[] AS c)
         SELECT count(*)::text AS count FROM transfer_params, ${quote(table)} WHERE ${plan.count}`,
        [this.scope.spaceIds, this.scope.userIds, this.scope.organizationIds],
      );
      if (rows[0]!.count !== "0")
        this.note("Not copied", `${table}: ${rows[0]!.count} (${plan.skip})`);
    }
  }

  result(): FollowUps {
    const result: FollowUps = Object.fromEntries(this.items);
    for (const [heading, counts] of this.tallies)
      result[heading] = [...counts].map(([key, count]) => `${key}: ${count}`);
    return result;
  }
}

export function formatFollowUps(followUps: FollowUps): string {
  const sections = Object.entries(followUps);
  if (!sections.length) return "Follow-ups: none\n";
  return `Follow-ups:\n${sections
    .map(([heading, items]) => `- ${heading}\n${items.map((item) => `    ${item}`).join("\n")}`)
    .join("\n")}\n`;
}
