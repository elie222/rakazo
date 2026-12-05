import { activeOrganizationForSpace, canShareWithOrganization } from "@rakazo/core/organizations";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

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
  "skills" | "skill" | "skillSharing" | "saveSkill" | "removeSkill"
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
