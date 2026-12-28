import type { RunActivityRow } from "@rakazo/contracts";
import { ACTIVITY_STATUSES, filterActivityRuns } from "@rakazo/core/activity-filters";
import { activitySections } from "@rakazo/core/activity-sections";
import { chatSnoozed } from "@rakazo/core/chat-snooze";
import { activityPreviewText } from "@rakazo/i18n/activity-preview";
import { runStatusMessages } from "@rakazo/i18n/run-status";
import type { Result, Sources } from "../../app.contract.d.ts";
import { rpc } from "../api/client.ts";

type ActivityEntry = Result<"runActivity">["active"][number];
type SectionEntry = Omit<ActivityEntry, "groupId" | "status"> &
  Pick<RunActivityRow, "groupId" | "status">;
type ActivityRow = Result<"filterRunActivity">["recent"][number];

const activityStatus = (value: string) => ACTIVITY_STATUSES.find((status) => status === value);

function rosterFor(chats: Parameters<Sources["runActivity"]>[0][1]) {
  return chats.map(({ id, kind, unread, wake }) => ({
    id,
    kind,
    unread,
    snoozedUntil: wake > 0 ? new Date(wake).toISOString() : null,
  }));
}

function entryFor(run: RunActivityRow): ActivityEntry {
  return {
    id: run.runId,
    botId: run.botId,
    botName: run.botName,
    groupId: run.groupId ?? "",
    groupName: run.groupName ?? "",
    preview: activityPreviewText(run),
    status: run.status,
    updatedAt: run.updatedAt,
  };
}

function displayRun(run: SectionEntry): ActivityRow {
  const at = Date.parse(run.updatedAt);
  return {
    id: run.id,
    kind: run.groupId ? "group" : "bot",
    chatId: run.groupId || run.botId,
    title: run.botName,
    group: run.groupName,
    preview: run.preview,
    status: runStatusMessages[run.status].message,
    at: Number.isFinite(at) ? at : 0,
  };
}

function runForSections(run: ActivityEntry): SectionEntry[] {
  const status = activityStatus(run.status);
  return status ? [{ ...run, status, groupId: run.groupId || null }] : [];
}

export const activitySources: Pick<
  Sources,
  "dashboardCards" | "runActivity" | "filterRunActivity" | "activityFilterStatuses"
> = {
  dashboardCards: async ([spaceId, status], store) => {
    if (!spaceId) return [];
    const { items } = await rpc(
      store,
      "dashboard/list",
      { status: status === "resolved" ? "resolved" : "pending", limit: 50 },
      { space: spaceId },
    );
    return items.map(({ id, messageId, title, groupId, botId, groupName, botName }) => ({
      id,
      messageId,
      title,
      kind: groupId ? "group" : "bot",
      chatId: groupId ?? botId,
      chat: groupName ? `${botName} · ${groupName}` : botName,
    }));
  },

  activityFilterStatuses: () =>
    ACTIVITY_STATUSES.map((key) => ({ key, label: runStatusMessages[key].message })),

  runActivity: async ([spaceId, chats, statusKey], store) => {
    if (!spaceId) return { active: [], recent: [] };
    const now = Date.now();
    const roster = rosterFor(chats).filter((chat) => !chatSnoozed(chat, now));
    const filter = {
      bots: roster.filter((chat) => chat.kind === "bot").map((chat) => chat.id),
      groups: roster.filter((chat) => chat.kind === "group").map((chat) => chat.id),
    };
    const status = activityStatus(statusKey);
    const scope = { chats: filter, ...(status ? { status } : {}) };
    const [active, recent] = await Promise.all([
      rpc(store, "runs/list", { filter: "active", ...scope }, { space: spaceId }),
      rpc(store, "runs/list", { filter: "recent", ...scope }, { space: spaceId }),
    ]);
    const available = new Set(roster.map(({ kind, id }) => `${kind}:${id}`));
    const listed = (run: RunActivityRow) =>
      available.has(run.groupId ? `group:${run.groupId}` : `bot:${run.botId}`);
    return {
      active: active.runs.filter(listed).map(entryFor),
      recent: recent.runs.filter(listed).map(entryFor),
    };
  },

  filterRunActivity: ([batch, chats, query, statusKey, from, to]) => {
    const roster = rosterFor(chats);
    const filters = {
      query,
      status: activityStatus(statusKey) ?? ("all" as const),
      dateRange: { from, to },
    };
    const preview = (run: SectionEntry) => run.preview;
    const sections = activitySections({
      active: filterActivityRuns(batch.active.flatMap(runForSections), filters, preview),
      recent: filterActivityRuns(batch.recent.flatMap(runForSections), filters, preview),
      bots: roster.filter((chat) => chat.kind === "bot"),
      groups: roster.filter((chat) => chat.kind === "group"),
    });
    return {
      attention: sections.attention.map(displayRun),
      working: sections.working.map(displayRun),
      recent: sections.settled.map(displayRun),
    };
  },
};
