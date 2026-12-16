import { createHash } from "node:crypto";
import { ORPCError } from "@orpc/server";
import { readLocalPlugin } from "@rakazo/adapters";
import {
  assertPersonalToolAllowed,
  availableSkillsIn,
  createThreadEvents,
  runAsTenant,
} from "@rakazo/db";
import { persistPlugin } from "../../integrations/plugin-installs.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

export const localPluginCommand: AdminCommand = {
  path: ["plugin", "local"],
  usage: "<spaceId> <userId> <directory> [sha256:preview-digest]",
  flags: [],
  parse: ([spaceId, userId, directory, confirm, ...extra]) => {
    if (!spaceId || !userId || !directory || extra.length) return null;
    if (confirm !== undefined && !/^sha256:[a-f0-9]{64}$/.test(confirm)) return null;
    return (context) => localPlugin(context, { spaceId, userId, directory, confirm });
  },
};

export async function localPlugin(
  {
    prisma,
    secrets,
    signal,
    realtime,
  }: Pick<AdminContext, "prisma" | "secrets" | "signal" | "realtime">,
  {
    spaceId,
    userId,
    directory,
    confirm,
  }: {
    spaceId: string;
    userId: string;
    directory: string;
    confirm?: string;
  },
): Promise<AdminResult> {
  const membership = await prisma.spaceMember.findUnique({
    where: { spaceId_userId: { spaceId, userId } },
    select: { member: { select: { user: { select: { email: true } } } } },
  });
  if (!membership) throw new AdminCommandError("The user is not a member of this Space.");
  const actor = { spaceId, userId, email: membership.member.user.email, isDeploymentOwner: false };
  await assertPersonalToolAllowed(prisma, spaceId, "pluginSkills");
  const plugin = await readLocalPlugin(directory, signal).catch((error: unknown) => {
    throw new AdminCommandError(error instanceof Error ? error.message : "Could not read plugin");
  });
  // Personal plugin installs reach all the user's Spaces. Keep even their Space-specific skills.
  const existing = await prisma.agentSkill.findMany({
    where: { OR: [{ userId }, await availableSkillsIn(prisma, actor)] },
    select: { name: true },
  });
  const taken = new Set(existing.map(({ name }) => name.toLowerCase()));
  const kept = plugin.skills
    .filter(({ name }) => taken.has(name.toLowerCase()))
    .map(({ name }) => name);
  const skills = plugin.skills.filter(({ name }) => !taken.has(name.toLowerCase()));
  const names = skills.map(({ name }) => name);
  const digest =
    "sha256:" +
    createHash("sha256")
      .update(JSON.stringify([spaceId, userId, plugin.name, plugin.digest, names]))
      .digest("hex");
  const skipped = plugin.skipped.map(({ name, reason }) => `${name} (${reason})`);
  const json = {
    name: plugin.name,
    spaceId,
    userId,
    digest,
    skills: names,
    kept,
    builtins: plugin.builtinNames,
    skipped,
  };
  if (!confirm) {
    return {
      json,
      text: [
        `Previewing ${plugin.name} for ${userId} in all their Spaces. Only skills will be installed.`,
        `Add ${names.length} — ${names.join(", ") || "none"}`,
        `Keep existing — ${[...kept, ...plugin.builtinNames].join(", ") || "none"}`,
        ...skipped.map((s) => `Skip ${s}`),
        ...(names.length ? [`To install, repeat the command and append ${digest}`] : []),
      ].join("\n"),
    };
  }
  if (confirm !== digest)
    throw new AdminCommandError("Plugin content or selection changed. Preview again.");
  if (!skills.length) throw new AdminCommandError("No new skills to install.");
  const source = { gitUrl: `rakazo://local/${plugin.name}/${plugin.resolvedSha}` };
  const install = await runAsTenant(actor, () =>
    persistPlugin(
      {
        prisma,
        secrets,
        assertEndpoint: async () => {
          throw new AdminCommandError("Local plugins only install skills.");
        },
      },
      actor,
      { ...plugin, digest, source, skills, mcpServers: [] },
      { name: plugin.name, pluginParts: ["skills"] },
      null,
      signal,
    ),
  ).catch((error: unknown) => {
    if (error instanceof ORPCError) throw new AdminCommandError(error.message);
    throw error;
  });
  await createThreadEvents(prisma, realtime).publishSpaceChange?.(spaceId, "capabilities");
  return {
    text: `Installed ${names.join(", ")}. Kept all existing skills.`,
    json: { ...json, installId: install.id },
  };
}
