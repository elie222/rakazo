import { PluginPreviewSchema } from "@rakazo/contracts";
import {
  installedPluginParts,
  matchesWordPrefixes,
  pluginSearchText,
} from "@rakazo/core/app-catalog";
import { activeOrganizationForSpace, canShareWithOrganization } from "@rakazo/core/organizations";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rethrowBake, rpc } from "../api/client.ts";

const NEW_SKILL = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

const NO_SKILL: Result<"skill"> = {
  id: "",
  name: "",
  content: "",
  readOnly: false,
  organization: false,
};

export const skillSources: Pick<
  Sources,
  | "skills"
  | "skill"
  | "skillSharing"
  | "skillPacks"
  | "searchSkillPacks"
  | "saveSkill"
  | "removeSkill"
> = {
  // Your own skills and the built-in ones; plugin skills are listed by their plugin.
  skills: async ([spaceId], store) => {
    if (!spaceId) return [];
    const skills = await rpc(store, "agentSkills/list", undefined, { space: spaceId });
    return skills
      .filter((skill) => skill.source !== "plugin")
      .map((skill) => ({
        id: skill.id,
        name: skill.name,
        detail: skill.organization ? "Organization" : skill.description,
      }));
  },

  skillPacks: async ([spaceId], store) => {
    const empty = { spaceId, installed: [], available: [], partial: false };
    if (!spaceId) return empty;
    const scope = { space: spaceId };
    const [catalog, installs] = await Promise.allSettled([
      rpc(store, "marketplace/catalog", { query: "" }, scope),
      rpc(store, "capabilities/list", undefined, scope),
    ]);
    if (catalog.status === "rejected") rethrowBake(catalog.reason);
    if (installs.status === "rejected") rethrowBake(installs.reason);
    const installedSources = new Set<string>();
    const installed = (installs.status === "fulfilled" ? installs.value : []).flatMap((install) => {
      if (install.kind !== "plugin" || !installedPluginParts(install.config).includes("skills"))
        return [];
      const preview = PluginPreviewSchema.safeParse(install.config);
      if (!preview.success || !preview.data.skills.length) return [];
      installedSources.add(install.source);
      const count = preview.data.skills.length;
      return [
        {
          id: install.id,
          source: install.source,
          name: install.name,
          detail: install.organization
            ? "Organization"
            : `${count} ${count === 1 ? "skill" : "skills"}`,
          search: "",
        },
      ];
    });
    const marketplace = catalog.status === "fulfilled" ? catalog.value : undefined;
    const available = (marketplace?.entries ?? []).flatMap((entry) =>
      !entry.hasConnector && entry.skillCount > 0 && !installedSources.has(entry.installedSource)
        ? [
            {
              id: entry.id,
              source: entry.source,
              name: entry.displayName,
              detail: entry.description,
              search: pluginSearchText(entry),
            },
          ]
        : [],
    );
    return {
      spaceId,
      installed,
      available,
      partial:
        !marketplace ||
        installs.status === "rejected" ||
        marketplace.unavailableRegistries.length > 0,
    };
  },

  searchSkillPacks: ([packs, query]) =>
    packs.filter((pack) => matchesWordPrefixes(pack.search, query)),

  // A new skill starts from the template the other clients offer.
  skill: async ([spaceId, skillId], store) => {
    if (skillId === "") return { ...NO_SKILL, content: NEW_SKILL };
    const skill = await rpc(store, "agentSkills/get", { skillId }, { space: spaceId });
    return {
      id: skill.id,
      name: skill.name,
      content: skill.content,
      readOnly: skill.readOnly,
      organization: skill.organization ?? false,
    };
  },

  skillSharing: async ([spaceId], store) => {
    const list = await rpc(store, "organizations/list", undefined);
    return { canShare: canShareWithOrganization(activeOrganizationForSpace(list, spaceId)) };
  },

  saveSkill: ([spaceId, skillId, content, organization], store) =>
    reply(async () => {
      const scope = { space: spaceId };
      if (skillId) await rpc(store, "agentSkills/update", { skillId, content }, scope);
      else
        await rpc(
          store,
          "agentSkills/create",
          { content, ...(organization ? { organization } : {}) },
          scope,
        );
    }),

  removeSkill: ([spaceId, skillId], store) =>
    reply(async () => {
      await rpc(store, "agentSkills/remove", { skillId }, { space: spaceId });
    }),
};
