import { enabledWorkspaceApps } from "@rakazo/contracts/labs";
import { collectionRecordTitleSource, formatFieldValue } from "@rakazo/core/record-format";
import { wallClock, zonedDateTime } from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { rpc, serverBase } from "../api/client.ts";
import { LAB_COPY } from "../settings/general.ts";

export const workspaceSources: Pick<
  Sources,
  "workspaceApps" | "workspaceRows" | "workspaceDetails"
> = {
  workspaceApps: async ([_spaceId], store) => {
    const me = await rpc(store, "me", {}, { space: null });
    return enabledWorkspaceApps(me.labs, { showCollections: true }).map(({ id, webPath }) => ({
      id,
      label: id === "collections" ? "Lists" : LAB_COPY[id].title,
      url: serverBase(store) + webPath,
    }));
  },

  workspaceRows: async ([space, selected, timeZone], store) => {
    if (!space) return [];
    if (selected === "collections") {
      const lists = await rpc(store, "collections/list", {}, { space });
      return lists
        .filter((list) => list.kind !== "calendar")
        .map((list) => ({
          id: list.id,
          mailbox: "",
          title: list.name,
          detail: list.fields.map((field) => field.name).join(" · "),
        }));
    }
    if (selected === "mail") {
      const { threads } = await rpc(store, "mail/threads", { folder: "inbox" }, { space });
      return threads.map((thread) => ({
        id: thread.id,
        mailbox: thread.mailboxId,
        title: thread.subject || "(No subject)",
        detail: thread.fromName || thread.fromAddress,
      }));
    }
    if (selected !== "calendar") return [];
    const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = wallClock(new Date(), zone).slice(0, 10);
    const end = new Date(today);
    end.setUTCDate(end.getUTCDate() + 30);
    const from = zonedDateTime(today, zone);
    const to = zonedDateTime(end.toISOString().slice(0, 10), zone);
    if (!from || !to) throw new Error("Invalid calendar range");
    const entries = await rpc(
      store,
      "calendar/range",
      { from: from.toISOString(), to: to.toISOString() },
      { space },
    );
    const day = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: zone });
    const time = new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone,
    });
    return entries.map((entry) => ({
      id: entry.id,
      mailbox: "",
      title: entry.title,
      detail: (entry.allDay ? day : time).format(new Date(entry.startsAt)),
    }));
  },

  workspaceDetails: async ([space, selected, id, mailboxId], store) => {
    if (!space || !id) return [];
    if (selected === "mail") {
      const thread = await rpc(store, "mail/thread", { mailboxId, threadId: id }, { space });
      return thread.messages.map((message) => ({
        id: message.id,
        title: message.fromName || message.fromAddress,
        body: message.text,
      }));
    }
    if (selected !== "collections") return [];
    const [{ fields }, records] = await Promise.all([
      rpc(store, "collections/get", { collectionId: id }, { space }),
      rpc(store, "collections/records/list", { collectionId: id }, { space }),
    ]);
    return records.map((record) => {
      const title = collectionRecordTitleSource(fields, record);
      return {
        id: record.id,
        title: title?.title ?? "Untitled",
        body: fields
          .flatMap((field) => {
            if (field.id === title?.fieldId || field.type === "relation") return [];
            const value = formatFieldValue(field, record.values[field.id], "Yes", "No");
            return value ? [`${field.name}: ${value}`] : [];
          })
          .join("\n"),
      };
    });
  },
};
