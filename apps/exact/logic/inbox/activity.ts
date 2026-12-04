import type { RunActivityRow } from "@rakazo/contracts";
import { activitySections } from "@rakazo/core/activity-sections";
import { chatSnoozed } from "@rakazo/core/chat-snooze";
import { runStatusMessages } from "@rakazo/i18n/run-status";
import type { Result, Sources } from "../../app.contract.d.ts";
import { rpc } from "../api/client.ts";

type ActivityRow = Result<"runActivity">["recent"][number];

function displayRun(run: RunActivityRow): ActivityRow {
  const at = Date.parse(run.updatedAt);
  return {
    id: run.runId,
    kind: run.groupId ? "group" : "bot",
    chatId: run.groupId ?? run.botId,
    title: run.groupName || run.botName,
    preview:
      run.groupId && run.promptSnippet
        ? `${run.botName} · ${run.promptSnippet}`
        : run.promptSnippet,
    status: runStatusMessages[run.status]?.message ?? "",
    at: Number.isFinite(at) ? at : 0,
  };
}

export const activitySources: Pick<Sources, "runActivity"> = {
  runActivity: async ([spaceId, chats], store) => {
    if (!spaceId) return { attention: [], working: [], recent: [] };
    const now = Date.now();
    const roster = chats.map(({ id, kind, unread, wake }) => ({
      id,
      kind,
      unread,
      snoozedUntil: wake > 0 ? new Date(wake).toISOString() : null,
    }));
    const bots = roster.filter((chat) => chat.kind === "bot");
    const groups = roster.filter((chat) => chat.kind === "group");
    const visible = (chat: (typeof roster)[number]) => !chatSnoozed(chat, now);
    const filter = {
      bots: bots.filter(visible).map((chat) => chat.id),
      groups: groups.filter(visible).map((chat) => chat.id),
    };
    const [active, recent] = await Promise.all([
      rpc(store, "runs/list", { filter: "active", chats: filter }, { space: spaceId }),
      rpc(store, "runs/list", { filter: "recent", chats: filter }, { space: spaceId }),
    ]);
    const available = new Set(roster.map(({ kind, id }) => `${kind}:${id}`));
    const listed = (run: RunActivityRow) =>
      available.has(run.groupId ? `group:${run.groupId}` : `bot:${run.botId}`);
    const sections = activitySections({
      active: active.runs.filter(listed),
      recent: recent.runs.filter(listed),
      bots,
      groups,
      now,
    });
    return {
      attention: sections.attention.map(displayRun),
      working: sections.working.map(displayRun),
      recent: sections.settled.map(displayRun),
    };
  },
};
