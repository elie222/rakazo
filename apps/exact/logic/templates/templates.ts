import type { Connection, ConnectionCatalogItem } from "@rakazo/contracts";
import { isCatalogItemConnected } from "@rakazo/core/app-catalog";
import { botTemplateApps } from "@rakazo/core/bot-templates";
import { formatCron } from "@rakazo/core/routine-presets";
import type { Sources } from "../../app.contract.d.ts";
import { ApiError, Refusal, reply, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";

/** Sent as the refusal's `data.reason` when a template changed after it was shown. */
const TEMPLATE_CHANGED = "template_changed";

/** What an optional read answers when the server refuses it or cannot be reached. */
async function refusedAs<T>(read: Promise<T>, fallback: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof ApiError) return fallback;
    throw error;
  }
}

export const templateSources: Pick<
  Sources,
  "botTemplates" | "createFromTemplate" | "templateSharing" | "shareTemplate" | "unshareTemplate"
> = {
  templateSharing: async ([botId], store) => {
    const { fingerprint, latest, listed } = await rpc(store, "bots/templateSharing", { botId });
    return {
      fingerprint,
      summary: latest?.template.summary ?? "",
      status: latest?.status ?? "",
      reason: latest?.reason ?? "",
      listed,
    };
  },

  shareTemplate: ([botId, fingerprint, summary], store) =>
    reply(async () => {
      await rpc(store, "bots/shareTemplate", { botId, fingerprint, summary });
    }),

  unshareTemplate: ([botId], store) =>
    reply(async () => {
      await rpc(store, "bots/unshareTemplate", { botId });
    }),

  botTemplates: async ([signedIn], store) => {
    if (!signedIn) return [];
    const templates = await rpc(store, "bots/templates", undefined);
    const needsApps = templates.some((template) => template.apps.length > 0);
    // The apps are a detail beside the template, as on mobile: a catalog that fails to load
    // leaves them out, and connections that fail to load show none of them as connected.
    const catalog: ConnectionCatalogItem[] = needsApps
      ? await refusedAs(rpc(store, "connections/catalog", {}), [])
      : [];
    const connections: Connection[] =
      catalog.length > 0 ? await refusedAs(rpc(store, "connections/list", undefined), []) : [];
    return templates.map((template) => ({
      id: template.id,
      version: template.version,
      name: template.name,
      summary: template.summary,
      sample: template.sample ?? "",
      botId: template.botId ?? "",
      parts: [
        { key: "bot", title: template.name, detail: "Instructions", body: template.instructions },
        ...template.skills.map((skill) => ({
          key: `skill:${skill.name}`,
          title: skill.name,
          detail: "Skill",
          body: skill.body,
        })),
        ...template.routines.map((routine, index) => ({
          key: `routine:${index}`,
          title: routine.name,
          detail: `${routine.crons.map((cron) => formatCron(cron)).join(", ")}, paused until you turn it on`,
          body: routine.prompt,
        })),
      ],
      apps: botTemplateApps(template, catalog).map((item) => ({
        key: item.slug,
        name: item.name,
        logo: item.logo ?? "",
        initial: initial(item.name),
        connected: isCatalogItemConnected(connections, item),
      })),
    }));
  },

  createFromTemplate: async ([templateId, version, name], store) => {
    let made = { id: "", stale: false };
    const result = await reply(async () => {
      try {
        const { bot } = await rpc(store, "bots/createFromTemplate", { templateId, version, name });
        made = { id: bot.id, stale: false };
      } catch (error) {
        if (error instanceof ApiError && error.reason === TEMPLATE_CHANGED) {
          made = { id: "", stale: true };
          throw new Refusal("This template was just updated. Check it again.");
        }
        throw error;
      }
    });
    return { ...result, ...made };
  },
};
